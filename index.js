import express from 'express';
import cors from 'cors';
import 'dotenv/config'
import { MongoClient, ObjectId } from 'mongodb';
import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)

const app = express();
const port = process.env.PORT || 5000;

//middleware
app.use(express.json());
app.use(cors());

const client = new MongoClient(`mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASSWORD}@cluster0.gd33szw.mongodb.net/`);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const connectedClient = await connectToMongoDB();
const database = connectedClient.db("hireloopdb");
const users = database.collection("user");
const jobs = database.collection("jobs");
const applications = database.collection("applications");
const payments = database.collection("payments");
const notifications = database.collection("notifications");

// Live USD -> BDT conversion. The rate is cached and refreshed automatically,
// so every new payment (and the payments listing) always has a current BDT
// amount without hardcoding an exchange rate.
const EXCHANGE_RATE_URL = 'https://open.er-api.com/v6/latest/USD';
const EXCHANGE_RATE_TTL_MS = 60 * 60 * 1000; // 1 hour
const EXCHANGE_RATE_RETRY_MS = 5 * 60 * 1000; // retry sooner after a failure
const FALLBACK_BDT_RATE = Number(process.env.BDT_FALLBACK_RATE) || 125;

let bdtRateCache = {
  rate: FALLBACK_BDT_RATE,
  updatedAt: null,
  fetchedAt: 0,
  source: 'fallback',
};

async function getUsdToBdtRate() {
  const now = Date.now();
  const ttl =
    bdtRateCache.source === 'live'
      ? EXCHANGE_RATE_TTL_MS
      : EXCHANGE_RATE_RETRY_MS;

  if (bdtRateCache.fetchedAt && now - bdtRateCache.fetchedAt < ttl) {
    return bdtRateCache;
  }

  try {
    const response = await fetch(EXCHANGE_RATE_URL, {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      throw new Error(`Exchange rate request failed with ${response.status}`);
    }

    const data = await response.json();
    const rate = Number(data?.rates?.BDT);

    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error('Exchange rate response did not include a valid BDT rate.');
    }

    bdtRateCache = {
      rate,
      updatedAt: data?.time_last_update_utc ?? new Date().toUTCString(),
      fetchedAt: now,
      source: 'live',
    };
  } catch (err) {
    console.dir(err);
    // Keep the last known rate instead of breaking payment processing.
    bdtRateCache = { ...bdtRateCache, fetchedAt: now };
  }

  return bdtRateCache;
}

function toBdtAmount(amount, currency, rate) {
  const value = Number(amount) || 0;
  const converted =
    String(currency || 'USD').toUpperCase() === 'BDT' ? value : value * rate;

  return Math.round(converted * 100) / 100;
}

function getQueryValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function getText(value) {
  const single = getQueryValue(value);
  return typeof single === 'string' ? single.trim() : '';
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EMPLOYMENT_TYPES = ['Full-time', 'Part-time', 'Contract', 'Internship'];

function normalizeEmploymentType(value) {
  if (!value) return '';

  const compact = value.toLowerCase().replace(/[^a-z]/g, '');

  return (
    EMPLOYMENT_TYPES.find(
      (type) => type.toLowerCase().replace(/[^a-z]/g, '') === compact
    ) ?? value
  );
}

function jobFilter(id) {
  return { _id: ObjectId.isValid(id) ? new ObjectId(id) : id };
}

// ---------------------------------------------------------------------------
// In-app notifications
//
// Every notification is stored per recipient user id so each dashboard
// (seeker, recruiter, admin) reads only its own messages. Notification writes
// must never break the main action (job post, application, status update),
// so failures are logged and swallowed.
// ---------------------------------------------------------------------------
const NOTIFICATION_ROLES = new Set(['seeker', 'recruiter', 'admin']);

async function createNotification({
  userId,
  role,
  type,
  title,
  message,
  link,
  actorId,
  actorName,
  actorRole,
  meta,
}) {
  const recipientId = getText(userId);

  if (!recipientId) return null;

  try {
    const document = {
      userId: recipientId,
      role: NOTIFICATION_ROLES.has(role) ? role : 'seeker',
      type: getText(type) || 'general',
      title: getText(title) || 'Notification',
      message: getText(message),
      link: getText(link) || null,
      read: false,
      createdAt: new Date(),
    };

    if (actorId) document.actorId = getText(actorId);
    if (actorName) document.actorName = getText(actorName);
    if (actorRole) document.actorRole = getText(actorRole);
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      document.meta = meta;
    }

    const result = await notifications.insertOne(document);
    return { _id: result.insertedId, ...document };
  } catch (err) {
    console.dir(err);
    return null;
  }
}

async function getUserDisplayName(userId, fallback = 'Someone') {
  const id = getText(userId);

  if (!id) return fallback;

  try {
    const user = await users.findOne(userFilter(id), {
      projection: { name: 1, email: 1 },
    });

    return getText(user?.name) || getText(user?.email) || fallback;
  } catch (err) {
    console.dir(err);
    return fallback;
  }
}

async function notifyAdmins(payload) {
  try {
    const admins = await users
      .find(
        { role: 'admin' },
        { projection: { _id: 1, id: 1, name: 1, email: 1 } }
      )
      .toArray();

    await Promise.allSettled(
      admins.map((admin) =>
        createNotification({
          ...payload,
          userId: String(admin._id ?? admin.id ?? ''),
          role: 'admin',
        })
      )
    );
  } catch (err) {
    console.dir(err);
  }
}

function formatNotificationScheduleDate(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return '';

  return `${new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(date)} UTC`;
}

app.get('/notifications', async (req, res) => {
  try {
    const userId = getText(req.query.userId);

    if (!userId) {
      return res.status(400).send({ message: 'userId is required.' });
    }

    const rawLimit = Number(getText(req.query.limit));
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200)
      : 100;

    const [items, unreadCount] = await Promise.all([
      notifications
        .find({ userId })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .toArray(),
      notifications.countDocuments({ userId, read: { $ne: true } }),
    ]);

    res.send({ success: true, notifications: items, unreadCount });
  } catch (err) {
    console.dir(err);
    res
      .status(500)
      .send({ success: false, message: 'Unable to load notifications.' });
  }
});

app.patch('/notifications/:id', async (req, res) => {
  try {
    const userId =
      getText(req.body?.userId) || getText(req.query.userId);

    if (!userId) {
      return res.status(400).send({ message: 'userId is required.' });
    }

    const read = req.body?.read !== false;
    const filter = {
      _id: jobFilter(req.params.id)._id,
      userId,
    };
    const result = await notifications.updateOne(filter, {
      $set: {
        read,
        readAt: read ? new Date() : null,
      },
    });

    if (result.matchedCount === 0) {
      return res.status(404).send({ message: 'Notification not found.' });
    }

    const updated = await notifications.findOne(filter);
    res.send(updated);
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to update the notification.' });
  }
});

app.post('/notifications/read-all', async (req, res) => {
  try {
    const userId = getText(req.body?.userId);

    if (!userId) {
      return res.status(400).send({ message: 'userId is required.' });
    }

    const result = await notifications.updateMany(
      { userId, read: { $ne: true } },
      { $set: { read: true, readAt: new Date() } }
    );

    res.send({ success: true, modifiedCount: result.modifiedCount });
  } catch (err) {
    console.dir(err);
    res
      .status(500)
      .send({ message: 'Unable to mark notifications as read.' });
  }
});

app.get('/', (req, res) => {
  res.send('Hello World!');
});

//user realted apis
app.get('/users', async(req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result);
});


app.get('/users/:id/premium', async(req, res) => {
  const id = req.params.id;
  const query = {_id: new ObjectId(id)}
  const result = await users.findOne(query, { projection: {premium: 1} });
  res.send(result);
});


// jobs related apis
app.get('/jobs', async (req, res) => {
  try {
    const filters = [];

    const search = getText(req.query.search) || getText(req.query.q);
    if (search) {
      const regex = { $regex: escapeRegex(search), $options: 'i' };

      filters.push({
        $or: [
          { title: regex },
          { company: regex },
          { description: regex },
          { location: regex },
          { type: regex },
          { workMode: regex },
        ],
      });
    }

    // `jobType` is kept as an alias so existing clients can keep using it.
    // Values such as "part-time" / "full time" are normalised to "Part-time"
    // / "Full-time" before matching the value stored in MongoDB.
    const jobType = normalizeEmploymentType(
      getText(req.query.jobType) || getText(req.query.type)
    );
    if (jobType) {
      filters.push({ type: jobType });
    }

    const category = getText(req.query.category);
    if (category) {
      const regex = { $regex: escapeRegex(category), $options: 'i' };

      filters.push({
        $or: [
          { category: regex },
          { title: regex },
          { description: regex },
          { company: regex },
          { location: regex },
          { type: regex },
          { workMode: regex },
        ],
      });
    }

    const workMode = getText(req.query.workMode);
    if (workMode) {
      filters.push({ workMode });
    }

    // `isRemote=true` means Remote only, `isRemote=false` means non-remote.
    const isRemote = getText(req.query.isRemote);
    if (isRemote === 'true') {
      filters.push({ workMode: 'Remote' });
    } else if (isRemote === 'false') {
      filters.push({ workMode: { $ne: 'Remote' } });
    }

    const location = getText(req.query.location);
    if (location) {
      const regex = { $regex: escapeRegex(location), $options: 'i' };

      filters.push({
        $or: [{ location: regex }, { workMode: regex }],
      });
    }

    // Recruiter dashboards only ask for their own postings. Public listings
    // simply omit this filter and still see every open role.
    const recruiterId =
      getText(req.query.recruiterId) || getText(req.query.ownerId);
    if (recruiterId) {
      filters.push({ recruiterId });
    }

    // Public listings should only expose open roles. Pass ?status=all to
    // retrieve every status (useful for admin tooling).
    const status = getText(req.query.status);
    if (status && status.toLowerCase() !== 'all') {
      filters.push({ status });
    } else if (!status) {
      filters.push({ status: 'Active' });
    }

    const query = filters.length > 0 ? { $and: filters } : {};
    const cursor = jobs.find(query).sort({ createdAt: -1, _id: -1 });
    const result = await cursor.toArray();

    res.send(result);
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to load jobs.' });
  }
});

// jobs related apis
app.post('/jobs', async (req, res) => {
  try {
    const job = { ...(req.body ?? {}) };
    delete job.approvedAt;
    delete job.moderatedAt;
    delete job.moderatedBy;
    delete job.flaggedAt;
    delete job.submittedAt;

    if (!job || typeof job !== 'object' || typeof job.title !== 'string' || job.title.trim().length === 0) {
      return res.status(400).send({ message: 'Job title is required.' });
    }

    const recruiterId = getText(job.recruiterId);

    if (!recruiterId) {
      return res.status(400).send({ message: 'Sign in as a recruiter to create a job.' });
    }

    // GUARD: free recruiters can publish FREE_JOB_POST_LIMIT jobs. After that
    // they must be premium before another posting can be created.
    const usage = await getJobPostingUsage(recruiterId);

    if (!usage.canPost) {
      return res.status(403).send({
        success: false,
        requiresPremium: true,
        message: `Free plan allows ${FREE_JOB_POST_LIMIT} job posts. Upgrade to Premium for unlimited postings.`,
        usage,
      });
    }

    const recruiterName = await getUserDisplayName(recruiterId, 'A recruiter');
    const document = {
      ...job,
      recruiterId,
      kind: job.kind ?? 'job',
      // New postings wait for admin approval before they go live.
      status: 'Pending',
      applicants: job.applicants ?? 0,
      posted: job.posted ?? 'Just now',
      createdAt: job.createdAt ?? new Date(),
      submittedAt: new Date(),
    };

    const result = await jobs.insertOne(document);

    await notifyAdmins({
      type: 'job_posted',
      title: 'New job posted',
      message: `${recruiterName} posted "${document.title}"${
        document.company ? ` at ${document.company}` : ''
      }. Review and approve it.`,
      link: '/dashboard/admin/jobs',
      actorId: recruiterId,
      actorName: recruiterName,
      actorRole: 'recruiter',
      meta: {
        jobId: String(result.insertedId),
        title: document.title,
        company: document.company || '',
      },
    });

    res.status(201).send({ ...document, _id: result.insertedId });
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to create the job.' });
  }
});

// UPDATE
app.put('/jobs/:id', async (req, res) => {
  try {
    const updates = { ...(req.body ?? {}) };
    delete updates._id;
    delete updates.id;
    delete updates.approvedAt;
    delete updates.moderatedAt;
    delete updates.moderatedBy;
    delete updates.flaggedAt;
    delete updates.submittedAt;

    if (Object.keys(updates).length === 0) {
      return res.status(400).send({ message: 'No fields to update.' });
    }

    const filter = jobFilter(req.params.id);
    const existing = await jobs.findOne(filter);

    if (!existing) {
      return res.status(404).send({ message: 'Job not found.' });
    }

    // Recruiters can pause/close and re-activate an already approved posting,
    // but a draft (or a never-approved posting) must go through admin review.
    let submittedForApproval = false;

    if (
      updates.status === 'Active' &&
      existing.status !== 'Active' &&
      !existing.approvedAt
    ) {
      updates.status = 'Pending';
      updates.submittedAt = new Date();
      submittedForApproval = true;
    }

    if (updates.status === 'Paused' && existing.status === 'Active') {
      updates.approvedAt = existing.approvedAt ?? new Date();
    }

    const result = await jobs.updateOne(filter, { $set: updates });

    if (result.matchedCount === 0) {
      return res.status(404).send({ message: 'Job not found.' });
    }

    const job = await jobs.findOne(filter);

    if (submittedForApproval && job) {
      const recruiterName = await getUserDisplayName(
        job.recruiterId,
        'A recruiter'
      );

      await notifyAdmins({
        type: 'job_posted',
        title: 'New job posted',
        message: `${recruiterName} submitted "${job.title}"${
          job.company ? ` at ${job.company}` : ''
        } for approval.`,
        link: '/dashboard/admin/jobs',
        actorId: job.recruiterId,
        actorName: recruiterName,
        actorRole: 'recruiter',
        meta: {
          jobId: String(job._id),
          title: job.title,
          company: job.company || '',
        },
      });
    }

    res.send(job);
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to update the job.' });
  }
});

// Admin moderation: approving a job makes it live and notifies the recruiter
// who posted it. Flagging hides it and tells the recruiter why.
app.patch('/jobs/:id/status', async (req, res) => {
  try {
    const adminId =
      getText(req.body?.adminId) ||
      getText(req.query.adminId) ||
      getText(req.body?.recruiterId);

    if (!adminId) {
      return res.status(400).send({ message: 'adminId is required.' });
    }

    const admin = await users.findOne(userFilter(adminId), {
      projection: { name: 1, email: 1, role: 1 },
    });

    if (!admin || admin.role !== 'admin') {
      return res
        .status(403)
        .send({ message: 'Only an admin can moderate job postings.' });
    }

    const status = getText(req.body?.status);
    const allowedStatuses = new Set([
      'Active',
      'Pending',
      'Flagged',
      'Paused',
      'Draft',
      'Closed',
    ]);

    if (!allowedStatuses.has(status)) {
      return res.status(400).send({ message: 'Invalid job status.' });
    }

    const filter = jobFilter(req.params.id);
    const job = await jobs.findOne(filter);

    if (!job) {
      return res.status(404).send({ message: 'Job not found.' });
    }

    const updates = {
      status,
      moderatedAt: new Date(),
      moderatedBy: adminId,
    };

    if (status === 'Active') {
      updates.approvedAt = new Date();
    } else if (status === 'Flagged') {
      updates.flaggedAt = new Date();
    }

    await jobs.updateOne(filter, { $set: updates });
    const updated = await jobs.findOne(filter);
    const adminName =
      getText(admin.name) || getText(admin.email) || 'An admin';

    if (status === 'Active' && job.status !== 'Active' && job.recruiterId) {
      await createNotification({
        userId: job.recruiterId,
        role: 'recruiter',
        type: 'job_approved',
        title: 'Job approved',
        message: `Your job "${job.title}"${
          job.company ? ` at ${job.company}` : ''
        } was approved and is now live.`,
        link: `/dashboard/recruiter/jobs/${String(job._id)}`,
        actorId: adminId,
        actorName: adminName,
        actorRole: 'admin',
        meta: {
          jobId: String(job._id),
          title: job.title,
          status: 'Active',
        },
      });
    } else if (
      status === 'Flagged' &&
      job.status !== 'Flagged' &&
      job.recruiterId
    ) {
      await createNotification({
        userId: job.recruiterId,
        role: 'recruiter',
        type: 'job_flagged',
        title: 'Job posting flagged',
        message: `Your job "${job.title}"${
          job.company ? ` at ${job.company}` : ''
        } was flagged by an admin and hidden from candidates.`,
        link: `/dashboard/recruiter/jobs/${String(job._id)}`,
        actorId: adminId,
        actorName: adminName,
        actorRole: 'admin',
        meta: {
          jobId: String(job._id),
          title: job.title,
          status: 'Flagged',
        },
      });
    }

    res.send(updated);
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to moderate the job.' });
  }
});

// DELETE
app.delete('/jobs/:id', async (req, res) => {
  try {
    const result = await jobs.deleteOne(jobFilter(req.params.id));

    if (result.deletedCount === 0) {
      return res.status(404).send({ message: 'Job not found.' });
    }

    res.send({ deleted: true, id: req.params.id });
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to delete the job.' });
  }
});

// DUPLICATE
app.post('/jobs/:id/duplicate', async (req, res) => {
  try {
    const source = await jobs.findOne(jobFilter(req.params.id));

    if (!source) {
      return res.status(404).send({ message: 'Job not found.' });
    }

    const recruiterId =
      source.recruiterId || getText(req.body?.recruiterId);

    if (recruiterId) {
      const usage = await getJobPostingUsage(recruiterId);

      if (!usage.canPost) {
        return res.status(403).send({
          success: false,
          requiresPremium: true,
          message: `Free plan allows ${FREE_JOB_POST_LIMIT} job posts. Upgrade to Premium for unlimited postings.`,
          usage,
        });
      }
    }

    const {
      _id,
      approvedAt,
      moderatedAt,
      moderatedBy,
      flaggedAt,
      submittedAt,
      ...rest
    } = source;
    const copy = {
      ...rest,
      recruiterId: recruiterId || source.recruiterId,
      title: `${source.title} (Copy)`,
      status: 'Draft',
      applicants: 0,
      posted: 'Just now',
      createdAt: new Date(),
    };

    const result = await jobs.insertOne(copy);
    res.status(201).send({ ...copy, _id: result.insertedId });
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to duplicate the job.' });
  }
});

// ---------------------------------------------------------------------------
// Applications + free plan limit
//
// Every seeker can submit FREE_APPLICATION_LIMIT applications for free.
// After that the API refuses to create a new application until the user is
// marked as premium (unlimited applications).
// ---------------------------------------------------------------------------
const FREE_APPLICATION_LIMIT = 2;

function userFilter(userId) {
  return {
    $or: [
      // Better Auth stores `_id` as an ObjectId, while the session user id is
      // the hex string. `id` is kept for schemas that use a custom id.
      { _id: ObjectId.isValid(userId) ? new ObjectId(userId) : userId },
      { id: userId },
    ],
  };
}

function isPremiumUser(user) {
  if (!user) return false;

  const plan = typeof user.plan === 'string' ? user.plan.toLowerCase() : '';

  return (
    user.isPremium === true ||
    ['premium', 'growth', 'pro', 'professional'].includes(plan)
  );
}

// Recruiters can publish this many jobs for free. Premium accounts are
// unlimited. Drafts and duplicates also count as postings.
const FREE_JOB_POST_LIMIT = 3;

async function getJobPostingUsage(recruiterId) {
  const user = await users.findOne(userFilter(recruiterId));
  const isPremium = isPremiumUser(user);
  const used = await jobs.countDocuments({ recruiterId });
  const remaining = isPremium
    ? null
    : Math.max(0, FREE_JOB_POST_LIMIT - used);

  return {
    recruiterId,
    isPremium,
    used,
    limit: FREE_JOB_POST_LIMIT,
    remaining,
    canPost: isPremium || used < FREE_JOB_POST_LIMIT,
  };
}

app.get('/jobs/posting-usage', async (req, res) => {
  try {
    const recruiterId =
      getText(req.query.recruiterId) || getText(req.query.userId);

    if (!recruiterId) {
      return res.status(400).send({ message: 'recruiterId is required.' });
    }

    res.send(await getJobPostingUsage(recruiterId));
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to load job posting usage.' });
  }
});

async function getApplicationUsage(userId) {
  const user = await users.findOne(userFilter(userId));
  const isPremium = isPremiumUser(user);
  const used = await applications.countDocuments({ userId });
  const remaining = isPremium
    ? null
    : Math.max(0, FREE_APPLICATION_LIMIT - used);

  return {
    userId,
    isPremium,
    used,
    limit: FREE_APPLICATION_LIMIT,
    remaining,
    canApply: isPremium || used < FREE_APPLICATION_LIMIT,
  };
}

let applicationIndexesReady = false;

async function ensureApplicationIndexes() {
  if (applicationIndexesReady) return;

  try {
    // One application per user per job, no matter how many times the client
    // retries the request.
    await applications.createIndex(
      { userId: 1, jobId: 1 },
      { unique: true }
    );
    applicationIndexesReady = true;
  } catch (err) {
    console.dir(err);
  }
}

await ensureApplicationIndexes();

// How many free applications are left for this user?
app.get('/applications/usage', async (req, res) => {
  try {
    const userId = getText(req.query.userId);

    if (!userId) {
      return res.status(400).send({ message: 'userId is required.' });
    }

    res.send(await getApplicationUsage(userId));
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to load application usage.' });
  }
});

app.get('/applications', async (req, res) => {
  try {
    const userId = getText(req.query.userId);
    const recruiterId = getText(req.query.recruiterId);

    if (!userId && !recruiterId) {
      return res
        .status(400)
        .send({ message: 'userId or recruiterId is required.' });
    }

    if (userId) {
      const result = await applications
        .find({ userId })
        .sort({ createdAt: -1, _id: -1 })
        .toArray();

      // Join the job so the seeker can see where each application is and
      // where the role is located.
      const jobIdValues = [];

      for (const application of result) {
        if (!application.jobId) continue;

        jobIdValues.push(application.jobId);

        if (ObjectId.isValid(application.jobId)) {
          jobIdValues.push(new ObjectId(application.jobId));
        }
      }

      const relatedJobs =
        jobIdValues.length > 0
          ? await jobs
              .find(
                { _id: { $in: jobIdValues } },
                {
                  projection: {
                    title: 1,
                    company: 1,
                    location: 1,
                    type: 1,
                    workMode: 1,
                    status: 1,
                  },
                }
              )
              .toArray()
          : [];
      const relatedJobMap = new Map(
        relatedJobs.map((job) => [String(job._id), job])
      );

      return res.send(
        result.map((application) => ({
          ...application,
          job: relatedJobMap.get(String(application.jobId)) ?? null,
        }))
      );
    }

    // Recruiter view: only applications that belong to jobs this recruiter
    // posted. The dashboard must never see other recruiters' candidates.
    const ownedJobs = await jobs
      .find(
        { recruiterId },
        {
          projection: {
            title: 1,
            company: 1,
            location: 1,
            type: 1,
            workMode: 1,
            status: 1,
          },
        }
      )
      .toArray();

    if (ownedJobs.length === 0) {
      return res.send([]);
    }

    const jobMap = new Map(
      ownedJobs.map((job) => [String(job._id), job])
    );

    // Applications store `jobId` as the string form of the job id, but older
    // documents may use ObjectId values, so match both.
    const jobIdValues = [];

    for (const job of ownedJobs) {
      const id = String(job._id);
      jobIdValues.push(id);

      if (ObjectId.isValid(id)) {
        jobIdValues.push(new ObjectId(id));
      }
    }

    const result = await applications
      .find({ jobId: { $in: jobIdValues } })
      .sort({ createdAt: -1, _id: -1 })
      .toArray();

    // Join the applicant profile so the recruiter sees the latest name/email.
    const userIds = [
      ...new Set(result.map((application) => application.userId).filter(Boolean)),
    ];
    const userConditions = userIds.flatMap((id) => [
      { _id: ObjectId.isValid(id) ? new ObjectId(id) : id },
      { id },
    ]);
    const applicantUsers =
      userConditions.length > 0
        ? await users
            .find(
              { $or: userConditions },
              { projection: { name: 1, email: 1, image: 1 } }
            )
            .toArray()
        : [];

    const userMap = new Map();

    for (const user of applicantUsers) {
      userMap.set(String(user._id), user);

      if (user.id) {
        userMap.set(String(user.id), user);
      }
    }

    res.send(
      result.map((application) => ({
        ...application,
        job: jobMap.get(String(application.jobId)) ?? null,
        applicant: userMap.get(String(application.userId)) ?? null,
      }))
    );
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to load applications.' });
  }
});

const APPLICATION_STAGE_VALUES = new Set([
  'Applied',
  'New',
  'Screening',
  'Interview',
  'Offer',
  'Hired',
  'Rejected',
]);

const APPLICATION_SCHEDULE_KEYS = new Set([
  'screening',
  'interview',
  'offer',
  'hired',
  'rejected',
]);

// Recruiters can schedule any pipeline step. Values are stored as ISO strings
// so the seeker always sees an accurate local date/time in their account.
function parseScheduleUpdate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'schedule must be an object.' };
  }

  const parsed = {};

  for (const key of APPLICATION_SCHEDULE_KEYS) {
    if (!(key in input)) continue;

    const value = input[key];

    if (value === null || value === '') {
      parsed[key] = null;
      continue;
    }

    if (typeof value !== 'string') {
      return { error: `schedule.${key} must be a date string or null.` };
    }

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return { error: `schedule.${key} is not a valid date.` };
    }

    parsed[key] = date.toISOString();
  }

  return { schedule: parsed };
}

// Attendance / result for each hiring step. A no-show or failed result on the
// candidate's current step rejects the application automatically.
const APPLICATION_OUTCOME_KEYS = new Set(['screening', 'interview', 'offer']);
const ATTENDANCE_VALUES = new Set(['pending', 'attended', 'no-show']);
const RESULT_VALUES = new Set(['pending', 'passed', 'failed']);
const STAGE_KEY_BY_STATUS = {
  Applied: 'screening',
  New: 'screening',
  Screening: 'screening',
  Interview: 'interview',
  Offer: 'offer',
};

function parseOutcomesUpdate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'outcomes must be an object.' };
  }

  const parsed = {};

  for (const key of APPLICATION_OUTCOME_KEYS) {
    if (!(key in input)) continue;

    const value = input[key];

    if (value === null) {
      parsed[key] = null;
      continue;
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { error: `outcomes.${key} must be an object or null.` };
    }

    const entry = {};

    if ('attended' in value) {
      if (!ATTENDANCE_VALUES.has(value.attended)) {
        return { error: `Invalid attendance value for ${key}.` };
      }

      entry.attended = value.attended;
    }

    if ('passed' in value) {
      if (!RESULT_VALUES.has(value.passed)) {
        return { error: `Invalid result value for ${key}.` };
      }

      entry.passed = value.passed;
    }

    if (Object.keys(entry).length === 0) continue;

    entry.updatedAt = new Date().toISOString();
    parsed[key] = entry;
  }

  return { outcomes: parsed };
}

const SCHEDULE_LABELS = {
  screening: 'Screening',
  interview: 'Interview',
  offer: 'Offer',
  hired: 'Hired',
  rejected: 'Rejected',
};

const SCHEDULE_KEY_BY_STATUS = {
  Applied: 'screening',
  New: 'screening',
  Screening: 'screening',
  Interview: 'interview',
  Offer: 'offer',
  Hired: 'hired',
  Rejected: 'rejected',
};

function describeOutcomeEntry(key, entry) {
  const parts = [];

  if (key !== 'offer' && entry?.attended && entry.attended !== 'pending') {
    parts.push(entry.attended === 'attended' ? 'Attended' : 'No-show');
  }

  if (entry?.passed && entry.passed !== 'pending') {
    if (key === 'offer') {
      parts.push(
        entry.passed === 'passed' ? 'Offer accepted' : 'Offer declined'
      );
    } else {
      parts.push(entry.passed === 'passed' ? 'Passed' : 'Failed');
    }
  }

  return parts.join(' · ') || 'Pending';
}

function buildApplicationNotification({
  application,
  job,
  previousStatus,
  nextStatus,
  changedScheduleKeys,
  changedOutcomeKeys,
  effectiveSchedule,
}) {
  const roleTitle =
    getText(application.jobTitle) ||
    getText(job?.title) ||
    'the role';
  const company =
    getText(application.jobCompany) ||
    getText(job?.company) ||
    'The recruiter';

  if (nextStatus !== previousStatus) {
    const stageCopy = {
      Screening: [
        'Application in screening',
        `${company} moved your application for "${roleTitle}" to Screening.`,
      ],
      Interview: [
        'Interview stage',
        `${company} moved your application for "${roleTitle}" to Interview.`,
      ],
      Offer: [
        'Offer received',
        `${company} moved your application for "${roleTitle}" to Offer.`,
      ],
      Hired: [
        "You're hired!",
        `Congratulations! ${company} marked your application for "${roleTitle}" as Hired.`,
      ],
      Rejected: [
        'Application not selected',
        `${company} marked your application for "${roleTitle}" as Rejected.`,
      ],
      Applied: [
        'Application updated',
        `${company} moved your application for "${roleTitle}" back to Applied.`,
      ],
      New: [
        'Application updated',
        `${company} updated your application for "${roleTitle}".`,
      ],
    };
    const [title, baseMessage] = stageCopy[nextStatus] ?? [
      'Application updated',
      `${company} updated your application for "${roleTitle}" to ${nextStatus}.`,
    ];
    let message = baseMessage;
    const scheduleKey = SCHEDULE_KEY_BY_STATUS[nextStatus];
    const scheduleValue = scheduleKey
      ? effectiveSchedule?.[scheduleKey]
      : null;
    const formattedSchedule = scheduleValue
      ? formatNotificationScheduleDate(scheduleValue)
      : '';

    if (scheduleKey && formattedSchedule) {
      message += ` ${SCHEDULE_LABELS[scheduleKey]} time: ${formattedSchedule}.`;
    }

    return {
      type:
        nextStatus === 'Rejected'
          ? 'application_rejected'
          : 'application_status',
      title,
      message,
    };
  }

  if (changedScheduleKeys.length > 0) {
    const parts = changedScheduleKeys.map(({ key, value }) => {
      if (!value) {
        return `${SCHEDULE_LABELS[key]} time removed`;
      }

      const formatted = formatNotificationScheduleDate(value);
      return `${SCHEDULE_LABELS[key]} time set for ${formatted || value}`;
    });

    return {
      type: 'application_schedule',
      title: 'Schedule updated',
      message: `${company} updated your application for "${roleTitle}". ${parts.join(
        ' · '
      )}.`,
    };
  }

  if (changedOutcomeKeys.length > 0) {
    const parts = changedOutcomeKeys.map(
      ({ key, merged }) =>
        `${SCHEDULE_LABELS[key]}: ${describeOutcomeEntry(key, merged)}`
    );

    return {
      type: 'application_outcome',
      title: 'Application result updated',
      message: `${company} updated your application for "${roleTitle}". ${parts.join(
        ' · '
      )}.`,
    };
  }

  return null;
}

// Recruiters move candidates through their pipeline, set interview/offer/hired
// dates, and record attendance + pass/fail results. Only the owner of the job
// can change an application.
app.patch('/applications/:id', async (req, res) => {
  try {
    const body = req.body ?? {};
    const recruiterId =
      getText(body.recruiterId) || getText(req.query.recruiterId);

    if (!recruiterId) {
      return res.status(400).send({ message: 'recruiterId is required.' });
    }

    const status = getText(body.status);

    if (status && !APPLICATION_STAGE_VALUES.has(status)) {
      return res.status(400).send({ message: 'Invalid application status.' });
    }

    let scheduleUpdate = null;

    if (body.schedule !== undefined) {
      const parsed = parseScheduleUpdate(body.schedule);

      if (parsed.error) {
        return res.status(400).send({ message: parsed.error });
      }

      scheduleUpdate = parsed.schedule;
    }

    let outcomesUpdate = null;

    if (body.outcomes !== undefined) {
      const parsed = parseOutcomesUpdate(body.outcomes);

      if (parsed.error) {
        return res.status(400).send({ message: parsed.error });
      }

      outcomesUpdate = parsed.outcomes;
    }

    if (!status && scheduleUpdate === null && outcomesUpdate === null) {
      return res
        .status(400)
        .send({ message: 'status, schedule or outcomes is required.' });
    }

    const filter = jobFilter(req.params.id);
    const application = await applications.findOne(filter);

    if (!application) {
      return res.status(404).send({ message: 'Application not found.' });
    }

    const job = await jobs.findOne(jobFilter(application.jobId));

    if (!job || job.recruiterId !== recruiterId) {
      return res.status(403).send({
        message: 'You can only manage applications for your own jobs.',
      });
    }

    const updates = { updatedAt: new Date() };
    const previousStatus = getText(application.status) || 'Applied';
    let nextStatus = status || previousStatus;
    const changedScheduleKeys = [];

    if (scheduleUpdate) {
      for (const [key, value] of Object.entries(scheduleUpdate)) {
        updates[`schedule.${key}`] = value;

        if ((application.schedule?.[key] ?? null) !== (value ?? null)) {
          changedScheduleKeys.push({ key, value });
        }
      }
    }

    const changedOutcomeKeys = [];

    if (outcomesUpdate) {
      for (const [key, value] of Object.entries(outcomesUpdate)) {
        updates[`outcomes.${key}`] = value;

        if (value) {
          const previousOutcome = application.outcomes?.[key] ?? {};
          const attendedChanged =
            'attended' in value &&
            (value.attended ?? 'pending') !==
              (previousOutcome.attended ?? 'pending');
          const passedChanged =
            'passed' in value &&
            (value.passed ?? 'pending') !==
              (previousOutcome.passed ?? 'pending');

          if (attendedChanged || passedChanged) {
            changedOutcomeKeys.push({
              key,
              merged: { ...previousOutcome, ...value },
            });
          }
        }
      }

      // A candidate who did not attend or did not pass the current step is
      // rejected and cannot move to the next stage.
      const currentKey = STAGE_KEY_BY_STATUS[application.status];
      const updatedCurrent = currentKey
        ? outcomesUpdate[currentKey]
        : null;

      if (currentKey && updatedCurrent) {
        const merged = {
          ...(application.outcomes?.[currentKey] ?? {}),
          ...updatedCurrent,
        };

        if (
          nextStatus !== 'Hired' &&
          nextStatus !== 'Rejected' &&
          (merged.attended === 'no-show' || merged.passed === 'failed')
        ) {
          nextStatus = 'Rejected';
          updates.rejectedAt = new Date();
        }
      }
    }

    if (nextStatus) {
      updates.status = nextStatus;
    }

    await applications.updateOne(filter, { $set: updates });

    const updated = await applications.findOne(filter);

    try {
      const effectiveSchedule = {
        ...(application.schedule ?? {}),
        ...(scheduleUpdate ?? {}),
      };
      const notification = buildApplicationNotification({
        application,
        job,
        previousStatus,
        nextStatus,
        changedScheduleKeys,
        changedOutcomeKeys,
        effectiveSchedule,
      });

      if (notification && application.userId) {
        await createNotification({
          userId: application.userId,
          role: 'seeker',
          type: notification.type,
          title: notification.title,
          message: notification.message,
          link: '/dashboard/seeker/applications',
          actorId: recruiterId,
          actorName: getText(job.company) || 'Recruiter',
          actorRole: 'recruiter',
          meta: {
            applicationId: String(application._id),
            jobId: String(application.jobId ?? ''),
            status: nextStatus,
          },
        });
      }
    } catch (notifyError) {
      console.dir(notifyError);
    }

    res.send(updated);
  } catch (err) {
    console.dir(err);
    res.status(500).send({ message: 'Unable to update the application.' });
  }
});

app.post('/applications', async (req, res) => {
  const body = req.body ?? {};
  const userId = getText(body.userId);
  const jobId = getText(body.jobId);

  try {
    if (!userId || !jobId) {
      return res
        .status(400)
        .send({ message: 'userId and jobId are required.' });
    }

    // GUARD: the same job cannot be applied to twice.
    const existing = await applications.findOne({ userId, jobId });

    if (existing) {
      return res.send({
        success: true,
        alreadyApplied: true,
        requiresPremium: false,
        application: existing,
        usage: await getApplicationUsage(userId),
      });
    }

    // GUARD: free plan allows only FREE_APPLICATION_LIMIT applications.
    const usage = await getApplicationUsage(userId);

    if (!usage.canApply) {
      return res.status(403).send({
        success: false,
        requiresPremium: true,
        message: `Free plan allows ${FREE_APPLICATION_LIMIT} applications. Upgrade to Premium for unlimited applications.`,
        usage,
      });
    }

    const application = {
      userId,
      jobId,
      jobTitle: getText(body.jobTitle),
      jobCompany: getText(body.jobCompany),
      applicantName: getText(body.applicantName),
      email: getText(body.email),
      phone: getText(body.phone),
      note: getText(body.note),
      resumeName: getText(body.resumeName),
      status: 'Applied',
      plan: usage.isPremium ? 'premium' : 'free',
      createdAt: new Date(),
    };

    const result = await applications.insertOne(application);

    // Keep the public "applicants" counter in sync.
    try {
      await jobs.updateOne(jobFilter(jobId), { $inc: { applicants: 1 } });
    } catch (err) {
      console.dir(err);
    }

    // Tell the recruiter who owns the job that a new candidate applied.
    try {
      const job = await jobs.findOne(jobFilter(jobId));

      if (job?.recruiterId) {
        const seeker = await users.findOne(userFilter(userId), {
          projection: { name: 1, email: 1 },
        });
        const applicantName =
          application.applicantName ||
          getText(seeker?.name) ||
          getText(seeker?.email) ||
          'A candidate';
        const jobTitle =
          application.jobTitle || getText(job.title) || 'your job';
        const company = application.jobCompany || getText(job.company);

        await createNotification({
          userId: job.recruiterId,
          role: 'recruiter',
          type: 'application_submitted',
          title: 'New application',
          message: `${applicantName} applied for "${jobTitle}"${
            company ? ` at ${company}` : ''
          }.`,
          link: `/dashboard/recruiter/applications/${String(
            result.insertedId
          )}`,
          actorId: userId,
          actorName: applicantName,
          actorRole: 'seeker',
          meta: {
            applicationId: String(result.insertedId),
            jobId: String(job._id ?? jobId),
            jobTitle,
            applicantName,
            status: 'Applied',
          },
        });
      }
    } catch (notifyError) {
      console.dir(notifyError);
    }

    res.status(201).send({
      success: true,
      alreadyApplied: false,
      requiresPremium: false,
      application: { _id: result.insertedId, ...application },
      usage: await getApplicationUsage(userId),
    });
  } catch (err) {
    // Race condition: another request inserted the same user/job first.
    if (err?.code === 11000) {
      const existing = await applications.findOne({ userId, jobId });

      return res.send({
        success: true,
        alreadyApplied: true,
        requiresPremium: false,
        application: existing,
        usage: await getApplicationUsage(userId),
      });
    }

    console.dir(err);
    res.status(500).send({ message: 'Unable to submit the application.' });
  }
});

//payment related apis

// GUARD (database level): one payment document per Stripe checkout session.
// The unique index makes duplicate inserts impossible even if two requests
// (for example two browser tabs) arrive at the same time.
let paymentIndexesReady = false;

async function ensurePaymentIndexes() {
  if (paymentIndexesReady) return;

  try {
    await payments.createIndex({ sessionId: 1 }, { unique: true });
    paymentIndexesReady = true;
  } catch (err) {
    // Older databases may already contain duplicate sessionId rows, which
    // stops the index from being created. The endpoint still has a lookup
    // guard below, so we log the problem instead of crashing the server.
    console.dir(err);
  }
}

await ensurePaymentIndexes();

app.post('/payment/checkout-verify', async (req, res) => {
  let sessionId = '';

  try {
    sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';

    if (!sessionId) {
      return res.status(400).send({ success: false, message: 'sessionId is required.' });
    }

    // GUARD (fast path): a refresh hits this branch and simply returns the
    // payment that was already saved. Nothing new is inserted.
    const existingPayment = await payments.findOne({ sessionId });

    if (existingPayment) {
      return res.send({
        success: true,
        alreadyProcessed: true,
        message: 'Payment already recorded for this session.',
        result: existingPayment,
      });
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const {
      status,
      payment_status,
      customer_email,
      metadata,
      payment_intent,
    } = session;

    // 1. is used new session
    // 2. check is the session id for the currently logged in user
    // 3. insert sessionId into the payment Collection
    // 4. update user information as premium user

    if (status !== 'complete' || payment_status !== 'paid') {
      return res.status(400).send({
        success: false,
        message: 'Payment is not complete yet.',
        status,
        payment_status,
      });
    }

    const rateInfo = await getUsdToBdtRate();
    const amount = (session.amount_total ?? 0) / 100;
    const currency = String(session.currency || 'usd').toUpperCase();

    const payment = {
      sessionId,
      status,
      payment_status,
      customer_email,
      userId: metadata?.userId ?? metadata?.user_id,
      plan: getText(metadata?.plan) || (metadata?.job_id ? 'application' : 'premium'),
      payment_intent,
      amount,
      currency,
      amount_bdt: toBdtAmount(amount, currency, rateInfo.rate),
      bdt_rate: rateInfo.rate,
      createdAt: new Date(),
    };

    // GUARD (atomic): $setOnInsert writes the document only when it does not
    // exist yet. A second request with the same sessionId updates nothing.
    await ensurePaymentIndexes();

    const insertResult = await payments.updateOne(
      { sessionId },
      { $setOnInsert: payment },
      { upsert: true }
    );

    const alreadyProcessed = !insertResult.upsertedId;
    const savedPayment = alreadyProcessed
      ? await payments.findOne({ sessionId })
      : { _id: insertResult.upsertedId, ...payment };

    // Only the very first request is allowed to upgrade the user.
    let updateResult = null;

    if (!alreadyProcessed && payment.userId) {
      if (payment.plan === 'premium') {
        // Premium purchase: unlimited applications from now on.
        updateResult = await users.updateOne(userFilter(payment.userId), {
          $set: {
            isPremium: true,
            plan: 'Premium',
            premiumSince: new Date(),
          },
        });
      } else if (metadata?.job_id) {
        // Legacy paid application: record it once, idempotently.
        const existingApplication = await applications.findOne({
          userId: payment.userId,
          jobId: metadata.job_id,
        });

        if (!existingApplication) {
          await applications
            .insertOne({
              userId: payment.userId,
              jobId: metadata.job_id,
              jobTitle: getText(metadata?.job_title),
              jobCompany: getText(metadata?.job_company),
              applicantName: getText(metadata?.applicant_name),
              email: customer_email,
              status: 'Applied',
              plan: 'paid',
              createdAt: new Date(),
            })
            .catch((err) => {
              if (err?.code !== 11000) console.dir(err);
            });
        }
      }
    }

    return res.status(alreadyProcessed ? 200 : 201).send({
      success: true,
      alreadyProcessed,
      result: savedPayment,
      updateResult,
    });
  } catch (err) {
    // Race condition: another request inserted the same session between our
    // lookup and our upsert.
    if (err?.code === 11000) {
      const payment = await payments.findOne({ sessionId });

      return res.send({
        success: true,
        alreadyProcessed: true,
        message: 'Payment already recorded for this session.',
        result: payment,
      });
    }

    console.dir(err);
    res.status(500).send({ success: false, message: 'Unable to verify the payment.' });
  }
})

// List payments with live BDT conversion. The stored USD amount is the source
// of truth; BDT is recalculated with the current exchange rate on every request.
app.get('/payments', async (req, res) => {
  try {
    const rateInfo = await getUsdToBdtRate();
    const paymentDocs = await payments.find({}).sort({ _id: -1 }).toArray();

    const result = [];

    for (const payment of paymentDocs) {
      let amount = Number(payment.amount);
      let currency = payment.currency;

      // Legacy rows saved before amount tracking: read the amount from Stripe.
      if (!Number.isFinite(amount) || !currency) {
        try {
          const session = await stripe.checkout.sessions.retrieve(payment.sessionId);
          amount = (session.amount_total ?? 0) / 100;
          currency = String(session.currency || 'usd').toUpperCase();
        } catch (err) {
          console.dir(err);
          amount = 0;
          currency = 'USD';
        }
      }

      result.push({
        ...payment,
        amount,
        currency,
        bdt_rate: rateInfo.rate,
        amount_bdt: toBdtAmount(amount, currency, rateInfo.rate),
      });
    }

    const paidPayments = result.filter((payment) => payment.payment_status === 'paid');
    const totalPaidUsd = paidPayments.reduce(
      (sum, payment) => sum + (payment.currency === 'USD' ? payment.amount : 0),
      0
    );
    const totalPaidBdt = paidPayments.reduce(
      (sum, payment) => sum + payment.amount_bdt,
      0
    );

    res.send({
      success: true,
      currency: 'BDT',
      bdt_rate: rateInfo.rate,
      rate_updated_at: rateInfo.updatedAt,
      rate_source: rateInfo.source,
      fetched_at: new Date().toISOString(),
      payments: result,
      summary: {
        total_paid_usd: Math.round(totalPaidUsd * 100) / 100,
        total_paid_bdt: Math.round(totalPaidBdt * 100) / 100,
        paid_count: paidPayments.length,
        total_count: result.length,
      },
    });
  } catch (err) {
    console.dir(err);
    res.status(500).send({ success: false, message: 'Unable to load payments.' });
  }
});

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});
