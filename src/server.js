import express from "express";
import cors from "cors";
import dotenv from "dotenv";

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

import { pool } from "./db.js";
import moderationRoutes, { isAuthorizedAdmin } from "./routes/moderation.js";
import publicProfileRoutes from "./routes/publicProfiles.js";

dotenv.config();

// ==================================================
// FIREBASE ADMIN INITIALIZATION
// ==================================================

if (!getApps().length) {
    initializeApp({
        credential: cert({
            projectId: process.env.FIREBASE_PROJECT_ID,
            clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
            privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
        }),
    });
}

const firebaseAuth = getAuth();

// ==================================================
// EXPRESS APP & CORS
// ==================================================

const app = express();
const PORT = process.env.PORT || 10000;

const allowedOrigins = process.env.FRONTEND_URL
    ? process.env.FRONTEND_URL.split(",").map((url) => url.trim())
    : ["http://localhost:5173", "http://127.0.0.1:5173"];

app.use(
    cors({
        origin: (origin, callback) => {
            if (!origin) return callback(null, true);
            if (allowedOrigins.includes(origin)) return callback(null, true);
            return callback(new Error("CORS: Origin not allowed"));
        },
        credentials: true,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization"],
    })
);

app.use(express.json());

// ==================================================
// FIREBASE AUTH MIDDLEWARE
// ==================================================

const requireAuth = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            return res.status(401).json({ success: false, message: "Valid authorization token required" });
        }

        const idToken = authHeader.split("Bearer ")[1];
        const decodedToken = await firebaseAuth.verifyIdToken(idToken);
        req.firebaseUser = decodedToken;
        next();
    } catch (error) {
        console.error("Firebase authentication error:", error);
        return res.status(401).json({ success: false, message: "Invalid or expired Firebase token" });
    }
};

// Helper to resolve internal Neon user_id from firebase_uid
async function getLocalUserId(clientOrPool, firebaseUid) {
    const res = await clientOrPool.query(
        "SELECT id FROM users WHERE firebase_uid = $1 LIMIT 1",
        [firebaseUid]
    );
    return res.rows[0]?.id || null;
}

// ==================================================
// HEALTH CHECK
// ==================================================

app.get("/api/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");
        res.json({ success: true, message: "Gyaan2Gain API is running", database: "connected" });
    } catch (error) {
        console.error("Database health check failed:", error);
        res.status(500).json({ success: false, message: "API is running but database connection failed" });
    }
});

// ==================================================
// SKILLS FETCHING (FOR ONBOARDING & PROFILE)
// ==================================================

app.get("/api/skills", async (req, res) => {
    try {
        const skillsResult = await pool.query(`
            SELECT skill_id, name, category_id 
            FROM skills 
            WHERE status = 'APPROVED' 
            ORDER BY name ASC
        `);
        res.json({ success: true, skills: skillsResult.rows });
    } catch (error) {
        console.error("Fetch skills error:", error);
        res.status(500).json({ success: false, message: "Failed to fetch skills" });
    }
});

// ==================================================
// ONBOARDING (PROFILE & SKILLS SETUP)
// ==================================================

app.post("/api/onboarding", requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
        const firebaseUid = req.firebaseUser.uid;
        const { fullName, username, bio, city, profileImageUrl, teachSkills, learnSkills } = req.body;

        await client.query("BEGIN");

        const userId = await getLocalUserId(client, firebaseUid);
        if (!userId) throw new Error("User not found");

        await client.query(
            `
            INSERT INTO user_profiles (user_id, full_name, username, bio, city, profile_image_url)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (user_id) DO UPDATE 
            SET full_name = EXCLUDED.full_name,
                username = EXCLUDED.username,
                bio = EXCLUDED.bio,
                city = EXCLUDED.city,
                profile_image_url = COALESCE(EXCLUDED.profile_image_url, user_profiles.profile_image_url),
                updated_at = NOW()
            `,
            [userId, fullName, username, bio || "", city || "", profileImageUrl || null]
        );

        const processSkills = async (skills, skillType) => {
            if (!skills || !skills.length) return;

            for (const skill of skills) {
                let actualSkillId = skill.id;

                if (skill.isCustom) {
                    const existing = await client.query(
                        "SELECT skill_id FROM skills WHERE lower(name) = lower($1)",
                        [skill.name]
                    );
                    if (existing.rows.length > 0) {
                        actualSkillId = existing.rows[0].skill_id;
                    } else {
                        const newSkill = await client.query(
                            `
                            INSERT INTO skills (name, skill_type, status, created_by)
                            VALUES ($1, 'USER', 'APPROVED', $2)
                            RETURNING skill_id
                            `,
                            [skill.name, userId]
                        );
                        actualSkillId = newSkill.rows[0].skill_id;
                    }
                }

                await client.query(
                    `
                    INSERT INTO user_skills (user_id, skill_id, skill_type) 
                    VALUES ($1, $2, $3)
                    ON CONFLICT (user_id, skill_id, skill_type) DO NOTHING
                    `,
                    [userId, actualSkillId, skillType]
                );
            }
        };

        await processSkills(teachSkills, "TEACH");
        await processSkills(learnSkills, "LEARN");

        await client.query("COMMIT");
        res.json({ success: true, message: "Profile setup complete" });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("Onboarding error:", error);
        res.status(500).json({ success: false, message: error.message || "Failed to save profile" });
    } finally {
        client.release();
    }
});

// ==================================================
// USER PROFILE MODULE (IDENTITY, AVATAR, SKILLS, AVAILABILITY)
// ==================================================

app.get("/api/profile/me", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) {
            return res.status(404).json({ success: false, message: "User record not found" });
        }

        const [profileRes, skillsRes, availRes, bookingsRes, peersRes, reviewsRes] = await Promise.all([
            pool.query(
                `SELECT up.*, u.email, u.phone_number, u.image AS auth_image, u.account_status, u.created_at AS member_since
                 FROM users u
                 LEFT JOIN user_profiles up ON up.user_id = u.id
                 WHERE u.id = $1`,
                [userId]
            ),
            pool.query(
                `SELECT us.id, us.skill_id, us.skill_type, s.name, s.status
                 FROM user_skills us
                 JOIN skills s ON us.skill_id = s.skill_id
                 WHERE us.user_id = $1
                 ORDER BY s.name ASC`,
                [userId]
            ),
            pool.query(
                `SELECT availability_id, day_of_week,
                        to_char(start_time, 'HH24:MI') AS start_time,
                        to_char(end_time, 'HH24:MI') AS end_time,
                        is_available
                 FROM availability
                 WHERE user_id = $1
                 ORDER BY day_of_week ASC, start_time ASC`,
                [userId]
            ),
            pool.query(
                `SELECT 
                    COUNT(*) FILTER (WHERE teacher_id = $1) AS total_teaching_sessions,
                    COUNT(*) FILTER (WHERE learner_id = $1) AS total_learning_sessions,
                    COUNT(*) FILTER (WHERE status = 'COMPLETED' AND (teacher_id = $1 OR learner_id = $1)) AS completed_sessions
                 FROM bookings`,
                [userId]
            ),
            pool.query(
                `SELECT DISTINCT up.user_id, up.full_name, up.username, up.city, up.profile_image_url, up.teaching_rating,
                        (SELECT s.name FROM user_skills us2 JOIN skills s ON s.skill_id = us2.skill_id 
                         WHERE us2.user_id = up.user_id AND us2.skill_type = 'TEACH' LIMIT 1) AS primary_skill
                 FROM user_profiles up
                 WHERE up.user_id <> $1
                 ORDER BY up.teaching_rating DESC NULLS LAST
                 LIMIT 6`,
                [userId]
            ),
            pool.query(
                `SELECT r.review_id, r.rating, r.comment, r.created_at,
                        up.full_name AS reviewer_name, up.profile_image_url AS reviewer_avatar
                 FROM reviews r
                 LEFT JOIN user_profiles up ON up.user_id = r.reviewer_id
                 WHERE r.reviewee_id = $1
                 ORDER BY r.created_at DESC
                 LIMIT 5`,
                [userId]
            ),
        ]);

        const raw = profileRes.rows[0] || {};
        const stats = bookingsRes.rows[0] || {};

        res.json({
            success: true,
            profile: {
                user_id: userId,
                full_name: raw.full_name || "",
                username: raw.username || "",
                bio: raw.bio || "",
                city: raw.city || "",
                profile_image_url: raw.profile_image_url || raw.auth_image || "svg:Afterclap.svg",
                email: raw.email || "",
                phone_number: raw.phone_number || "",
                account_status: raw.account_status || "ACTIVE",
                member_since: raw.member_since,
                teaching_rating: Number(raw.teaching_rating || 0),
                learning_rating: Number(raw.learning_rating || 0),
                teaching_review_count: Number(raw.teaching_review_count || 0),
                learning_review_count: Number(raw.learning_review_count || 0),
            },
            stats: {
                teaching_sessions: Number(stats.total_teaching_sessions || 0),
                learning_sessions: Number(stats.total_learning_sessions || 0),
                completed_sessions: Number(stats.completed_sessions || 0),
            },
            teachSkills: skillsRes.rows.filter((s) => s.skill_type === "TEACH"),
            learnSkills: skillsRes.rows.filter((s) => s.skill_type === "LEARN"),
            availability: availRes.rows,
            suggestedPeers: peersRes.rows,
            recentReviews: reviewsRes.rows,
        });
    } catch (error) {
        console.error("GET /api/profile/me error:", error);
        res.status(500).json({ success: false, message: "Failed to load profile" });
    }
});

app.patch("/api/profile/me", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        const { full_name, username, city, bio, profile_image_url } = req.body;
        if (!full_name || !full_name.trim()) {
            return res.status(400).json({ success: false, message: "Full name is required." });
        }

        const cleanUsername = username
            ? username.trim().toLowerCase().replace(/[^a-z0-9_]/g, "")
            : null;

        const { rows } = await pool.query(
            `INSERT INTO user_profiles (user_id, full_name, username, city, bio, profile_image_url)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (user_id) DO UPDATE SET
               full_name = EXCLUDED.full_name,
               username = EXCLUDED.username,
               city = EXCLUDED.city,
               bio = EXCLUDED.bio,
               profile_image_url = COALESCE(EXCLUDED.profile_image_url, user_profiles.profile_image_url),
               updated_at = NOW()
             RETURNING *`,
            [
                userId,
                full_name.trim(),
                cleanUsername || null,
                city?.trim() || "",
                bio?.trim() || "",
                profile_image_url || null,
            ]
        );

        res.json({ success: true, profile: rows[0] });
    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({ success: false, message: "That username is already taken." });
        }
        console.error("PATCH /api/profile/me error:", error);
        res.status(500).json({ success: false, message: "Failed to update profile" });
    }
});

app.post("/api/profile/skills", requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
        const userId = await getLocalUserId(client, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        const { skill_id, name, skill_type } = req.body;
        if (!["TEACH", "LEARN"].includes(skill_type)) {
            return res.status(400).json({ success: false, message: "skill_type must be TEACH or LEARN" });
        }

        await client.query("BEGIN");
        let resolvedSkillId = skill_id;

        if (!resolvedSkillId && name?.trim()) {
            const cleanName = name.trim();
            const existing = await client.query(
                "SELECT skill_id FROM skills WHERE lower(name) = lower($1) LIMIT 1",
                [cleanName]
            );
            if (existing.rows.length > 0) {
                resolvedSkillId = existing.rows[0].skill_id;
            } else {
                const created = await client.query(
                    `INSERT INTO skills (name, skill_type, status, created_by)
                     VALUES ($1, 'USER', 'APPROVED', $2)
                     RETURNING skill_id`,
                    [cleanName, userId]
                );
                resolvedSkillId = created.rows[0].skill_id;
            }
        }

        if (!resolvedSkillId) {
            await client.query("ROLLBACK");
            return res.status(400).json({ success: false, message: "Valid skill_id or skill name is required." });
        }

        await client.query(
            `INSERT INTO user_skills (user_id, skill_id, skill_type)
             VALUES ($1, $2, $3)
             ON CONFLICT (user_id, skill_id, skill_type) DO NOTHING`,
            [userId, resolvedSkillId, skill_type]
        );

        await client.query("COMMIT");
        res.status(201).json({ success: true, skill_id: resolvedSkillId });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("POST /api/profile/skills error:", error);
        res.status(500).json({ success: false, message: "Failed to add skill" });
    } finally {
        client.release();
    }
});

app.delete("/api/profile/skills/:id", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        await pool.query("DELETE FROM user_skills WHERE id = $1 AND user_id = $2", [req.params.id, userId]);
        res.json({ success: true });
    } catch (error) {
        console.error("DELETE /api/profile/skills error:", error);
        res.status(500).json({ success: false, message: "Failed to remove skill" });
    }
});

app.post("/api/profile/availability", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        const { day_of_week, start_time, end_time } = req.body;
        const day = Number(day_of_week);

        if (!Number.isInteger(day) || day < 0 || day > 6) {
            return res.status(400).json({ success: false, message: "day_of_week must be 0–6." });
        }
        if (!start_time || !end_time || end_time <= start_time) {
            return res.status(400).json({ success: false, message: "End time must be after start time." });
        }

        const overlap = await pool.query(
            `SELECT 1 FROM availability
             WHERE user_id = $1 AND day_of_week = $2
               AND start_time < $4::time AND end_time > $3::time`,
            [userId, day, start_time, end_time]
        );
        if (overlap.rows.length > 0) {
            return res.status(409).json({ success: false, message: "Overlaps with an existing slot on that day." });
        }

        const { rows } = await pool.query(
            `INSERT INTO availability (user_id, day_of_week, start_time, end_time, is_available)
             VALUES ($1, $2, $3::time, $4::time, true)
             RETURNING availability_id, day_of_week,
                       to_char(start_time, 'HH24:MI') AS start_time,
                       to_char(end_time, 'HH24:MI') AS end_time,
                       is_available`,
            [userId, day, start_time, end_time]
        );

        res.status(201).json({ success: true, slot: rows[0] });
    } catch (error) {
        console.error("POST /api/profile/availability error:", error);
        res.status(500).json({ success: false, message: "Failed to add availability slot" });
    }
});

app.delete("/api/profile/availability/:availabilityId", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        await pool.query(
            "DELETE FROM availability WHERE availability_id = $1 AND user_id = $2",
            [req.params.availabilityId, userId]
        );
        res.json({ success: true });
    } catch (error) {
        console.error("DELETE /api/profile/availability error:", error);
        res.status(500).json({ success: false, message: "Failed to delete availability slot" });
    }
});

// ==================================================
// STAGE 1: SERVICE LISTINGS (DISCOVER FEED & MANAGEMENT)
// ==================================================

// GET /api/listings - Public/authenticated discovery feed with provider availability
app.get("/api/listings", async (req, res) => {
    try {
        const { category, search, trialOnly } = req.query;
        const limit = Math.min(Number(req.query.limit) || 50, 100);
        const offset = Math.max(Number(req.query.offset) || 0, 0);

        const params = [];
        const conditions = [`sl.status = 'ACTIVE'`];

        if (category && category !== "All" && category !== "All Categories") {
            params.push(category);
            conditions.push(`COALESCE(c.name, 'Other') = $${params.length}`);
        }

        if (trialOnly === "true") {
            conditions.push(`sl.trial_available = true`);
        }

        if (search && search.trim() !== "") {
            params.push(`%${search.trim()}%`);
            conditions.push(
                `(sl.title ILIKE $${params.length} OR sl.description ILIKE $${params.length} OR s.name ILIKE $${params.length} OR up.full_name ILIKE $${params.length})`
            );
        }

        params.push(limit, offset);

        const query = `
            SELECT
                sl.listing_id,
                sl.provider_id,
                sl.skill_id,
                sl.title,
                sl.description,
                sl.pricing_type,
                sl.price,
                sl.trial_available,
                sl.status,
                sl.created_at,
                s.name AS skill_name,
                COALESCE(c.name, 'Other') AS category_name,
                COALESCE(up.full_name, u.name) AS provider_name,
                up.username AS provider_username,
                up.city AS provider_city,
                up.bio AS provider_bio,
                COALESCE(up.profile_image_url, u.image, 'svg:Afterclap.svg') AS provider_avatar,
                COALESCE(up.teaching_rating, 0) AS teaching_rating,
                COALESCE(up.teaching_review_count, 0) AS teaching_review_count,
                COALESCE(
                    (
                        SELECT json_agg(
                            json_build_object(
                                'availability_id', a.availability_id,
                                'day_of_week', a.day_of_week,
                                'start_time', to_char(a.start_time, 'HH24:MI'),
                                'end_time', to_char(a.end_time, 'HH24:MI')
                            )
                            ORDER BY a.day_of_week ASC, a.start_time ASC
                        )
                        FROM availability a
                        WHERE a.user_id = sl.provider_id AND a.is_available = true
                    ),
                    '[]'::json
                ) AS availability
            FROM service_listings sl
            JOIN users u ON sl.provider_id = u.id
            JOIN skills s ON sl.skill_id = s.skill_id
            LEFT JOIN categories c ON s.category_id = c.category_id
            LEFT JOIN user_profiles up ON sl.provider_id = up.user_id
            WHERE ${conditions.join(" AND ")}
            ORDER BY sl.created_at DESC
            LIMIT $${params.length - 1} OFFSET $${params.length}
        `;

        const { rows } = await pool.query(query, params);
        res.json({ success: true, listings: rows });
    } catch (error) {
        console.error("GET /api/listings error:", error);
        res.status(500).json({ success: false, message: "Failed to fetch service listings" });
    }
});

// GET /api/listings/me - Logged-in provider's own listings
app.get("/api/listings/me", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        const { rows } = await pool.query(
            `SELECT sl.*, s.name AS skill_name, COALESCE(c.name, 'Other') AS category_name
             FROM service_listings sl
             JOIN skills s ON sl.skill_id = s.skill_id
             LEFT JOIN categories c ON s.category_id = c.category_id
             WHERE sl.provider_id = $1 AND sl.status <> 'DELETED'
             ORDER BY sl.created_at DESC`,
            [userId]
        );
        res.json({ success: true, listings: rows });
    } catch (error) {
        console.error("GET /api/listings/me error:", error);
        res.status(500).json({ success: false, message: "Failed to fetch your listings" });
    }
});

// POST /api/listings - Publish a new service listing (FR-16, FR-17)
app.post("/api/listings", requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
        const userId = await getLocalUserId(client, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        const { skill_id, custom_skill_name, title, description, pricing_type, price, trial_available } = req.body;

        if (!title?.trim() || !description?.trim()) {
            return res.status(400).json({ success: false, message: "Title and description are required." });
        }

        const validPricingTypes = ["PER_HOUR", "PER_SESSION", "PER_DAY", "FIXED"];
        if (!validPricingTypes.includes(pricing_type)) {
            return res.status(400).json({ success: false, message: "Invalid pricing_type." });
        }

        const numericPrice = Number(price ?? 0);
        if (Number.isNaN(numericPrice) || numericPrice < 0) {
            return res.status(400).json({ success: false, message: "Price must be 0 or greater." });
        }

        await client.query("BEGIN");
        let resolvedSkillId = skill_id;

        if (!resolvedSkillId && custom_skill_name?.trim()) {
            const cleanName = custom_skill_name.trim();
            const existing = await client.query(
                "SELECT skill_id FROM skills WHERE lower(name) = lower($1) LIMIT 1",
                [cleanName]
            );
            if (existing.rows.length > 0) {
                resolvedSkillId = existing.rows[0].skill_id;
            } else {
                const createdSkill = await client.query(
                    `INSERT INTO skills (name, skill_type, status, created_by)
                     VALUES ($1, 'USER', 'APPROVED', $2)
                     RETURNING skill_id`,
                    [cleanName, userId]
                );
                resolvedSkillId = createdSkill.rows[0].skill_id;
            }
        }

        if (!resolvedSkillId) {
            await client.query("ROLLBACK");
            return res.status(400).json({ success: false, message: "Please select or enter a skill." });
        }

        await client.query(
            `INSERT INTO user_skills (user_id, skill_id, skill_type)
             VALUES ($1, $2, 'TEACH')
             ON CONFLICT (user_id, skill_id, skill_type) DO NOTHING`,
            [userId, resolvedSkillId]
        );

        const { rows } = await client.query(
            `INSERT INTO service_listings (
                provider_id, skill_id, title, description, pricing_type, price, trial_available, status
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE')
             RETURNING *`,
            [
                userId,
                resolvedSkillId,
                title.trim(),
                description.trim(),
                pricing_type,
                numericPrice,
                Boolean(trial_available),
            ]
        );

        await client.query("COMMIT");
        res.status(201).json({ success: true, listing: rows[0] });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("POST /api/listings error:", error);
        res.status(500).json({ success: false, message: "Failed to publish service listing" });
    } finally {
        client.release();
    }
});

// PATCH /api/listings/:id - Edit listing or toggle ACTIVE / PAUSED status (FR-18, FR-19)
app.patch("/api/listings/:id", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        const { title, description, pricing_type, price, trial_available, status } = req.body;

        const { rows } = await pool.query(
            `UPDATE service_listings
             SET title = COALESCE($1, title),
                 description = COALESCE($2, description),
                 pricing_type = COALESCE($3, pricing_type),
                 price = COALESCE($4, price),
                 trial_available = COALESCE($5, trial_available),
                 status = COALESCE($6, status),
                 updated_at = NOW()
             WHERE listing_id = $7 AND provider_id = $8
             RETURNING *`,
            [
                title?.trim() || null,
                description?.trim() || null,
                pricing_type || null,
                price !== undefined ? Number(price) : null,
                typeof trial_available === "boolean" ? trial_available : null,
                status || null,
                req.params.id,
                userId,
            ]
        );

        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: "Listing not found or unauthorized" });
        }

        res.json({ success: true, listing: rows[0] });
    } catch (error) {
        console.error("PATCH /api/listings/:id error:", error);
        res.status(500).json({ success: false, message: "Failed to update listing" });
    }
});

// ==================================================
// STAGE 2: BOOKINGS & 48-HOUR TRIAL WORKFLOW (FR-29 TO FR-42)
// ==================================================

// Helper to insert an in-app notification safely
async function createNotification(clientOrPool, userId, title, message, type = "BOOKING") {
    try {
        await clientOrPool.query(
            `INSERT INTO notifications (user_id, title, message, notification_type)
             VALUES ($1, $2, $3, $4)`,
            [userId, title, message, type]
        );
    } catch (err) {
        console.warn("Notification insert skipped:", err.message);
    }
}

// GET /api/bookings - All bookings where user is learner OR teacher, with payment & review state
app.get("/api/bookings", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        // Auto-expire any trials that passed trial_end (FR-41)
        await pool.query(`
            UPDATE booking_trials
            SET status = 'EXPIRED'
            WHERE status IN ('PENDING', 'ACTIVE') AND trial_end <= NOW()
        `);

        // Auto-complete active sessions whose end_time has elapsed & notify both participants
        const expiredSessions = await pool.query(
            `UPDATE bookings
             SET status = 'COMPLETED', updated_at = NOW()
             WHERE status IN ('ACCEPTED', 'ACTIVE')
               AND end_time IS NOT NULL
               AND end_time <= NOW()
             RETURNING booking_id, learner_id, teacher_id`
        );

        for (const row of expiredSessions.rows) {
            await createNotification(
                pool,
                row.teacher_id,
                "Session Timer Ended · Action Required",
                "Your mentoring session has finished! Please confirm payment received and rate your learner.",
                "SETTLEMENT"
            );
            await createNotification(
                pool,
                row.learner_id,
                "Session Timer Ended · Action Required",
                "Your learning session has finished! Please record your UPI/Cash payment and rate your mentor.",
                "SETTLEMENT"
            );
        }

        const { rows } = await pool.query(
            `SELECT
                b.booking_id,
                b.listing_id,
                b.learner_id,
                b.teacher_id,
                b.booking_type,
                b.status,
                b.start_time,
                b.end_time,
                b.expected_amount,
                b.learner_notes,
                b.created_at,
                CASE WHEN b.teacher_id = $1 THEN 'TEACHER' ELSE 'LEARNER' END AS role,
                sl.title AS listing_title,
                sl.pricing_type,
                s.name AS skill_name,
                COALESCE(c.name, 'Other') AS category_name,
                COALESCE(lp.full_name, lu.name) AS learner_name,
                COALESCE(lp.profile_image_url, lu.image, 'svg:Afterclap.svg') AS learner_avatar,
                COALESCE(tp.full_name, tu.name) AS teacher_name,
                COALESCE(tp.profile_image_url, tu.image, 'svg:Afterclap.svg') AS teacher_avatar,
                bt.trial_id,
                bt.trial_start,
                bt.trial_end,
                bt.status AS trial_status,
                p.payment_id,
                p.actual_amount,
                p.payment_method,
                p.payment_status,
                p.confirmed_by AS payment_confirmed_by,
                EXISTS (
                    SELECT 1 FROM reviews r
                    WHERE r.booking_id = b.booking_id AND r.reviewer_id = $1
                ) AS has_reviewed
             FROM bookings b
             JOIN service_listings sl ON b.listing_id = sl.listing_id
             JOIN skills s ON sl.skill_id = s.skill_id
             LEFT JOIN categories c ON s.category_id = c.category_id
             JOIN users lu ON b.learner_id = lu.id
             LEFT JOIN user_profiles lp ON b.learner_id = lp.user_id
             JOIN users tu ON b.teacher_id = tu.id
             LEFT JOIN user_profiles tp ON b.teacher_id = tp.user_id
             LEFT JOIN booking_trials bt ON b.booking_id = bt.booking_id
             LEFT JOIN payments p ON b.booking_id = p.booking_id
             WHERE b.learner_id = $1 OR b.teacher_id = $1
             ORDER BY b.created_at DESC`,
            [userId]
        );

        res.json({ success: true, bookings: rows });
    } catch (error) {
        console.error("GET /api/bookings error:", error);
        res.status(500).json({ success: false, message: "Failed to load bookings" });
    }
});

// POST /api/bookings - Initiate INSTANT or 48h TRIAL booking (enforces BR-02)
app.post("/api/bookings", requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
        const learnerId = await getLocalUserId(client, req.firebaseUser.uid);
        if (!learnerId) return res.status(404).json({ success: false, message: "User not found" });

        const { listing_id, booking_type, start_time, learner_notes } = req.body;
        if (!listing_id || !["INSTANT", "TRIAL"].includes(booking_type)) {
            return res.status(400).json({ success: false, message: "Valid listing_id and booking_type required." });
        }

        await client.query("BEGIN");

        const listingRes = await client.query(
            `SELECT listing_id, provider_id, title, price, trial_available, status
             FROM service_listings
             WHERE listing_id = $1 LIMIT 1`,
            [listing_id]
        );

        if (listingRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Service listing not found." });
        }

        const listing = listingRes.rows[0];

        if (listing.status !== "ACTIVE") {
            await client.query("ROLLBACK");
            return res.status(400).json({ success: false, message: "This listing is currently paused." });
        }

        if (listing.provider_id === learnerId) {
            await client.query("ROLLBACK");
            return res.status(400).json({ success: false, message: "You cannot book your own service listing." });
        }

        if (booking_type === "TRIAL" && !listing.trial_available) {
            await client.query("ROLLBACK");
            return res.status(400).json({ success: false, message: "48-hour trial is not enabled on this listing." });
        }

        const bookingRes = await client.query(
            `INSERT INTO bookings (
                listing_id, learner_id, teacher_id, booking_type, status, start_time, expected_amount, learner_notes
             )
             VALUES ($1, $2, $3, $4, 'REQUESTED', $5, $6, $7)
             RETURNING *`,
            [
                listing.listing_id,
                learnerId,
                listing.provider_id,
                booking_type,
                start_time || null,
                listing.price,
                learner_notes?.trim() || "",
            ]
        );

        const booking = bookingRes.rows[0];

        if (booking_type === "TRIAL") {
            await client.query(
                `INSERT INTO booking_trials (booking_id, trial_start, trial_end, status)
                 VALUES ($1, NOW(), NOW() + INTERVAL '48 hours', 'PENDING')`,
                [booking.booking_id]
            );
        }

        await createNotification(
            client,
            listing.provider_id,
            "New Session Request",
            `You received a ${booking_type === "TRIAL" ? "48h Trial" : "Standard"} request for "${listing.title}".`,
            "BOOKING_REQUEST"
        );

        await client.query("COMMIT");
        res.status(201).json({ success: true, booking });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("POST /api/bookings error:", error);
        res.status(500).json({ success: false, message: "Failed to create booking request" });
    } finally {
        client.release();
    }
});

// PATCH /api/bookings/:id/status - Role-aware lifecycle, live session timers & 48h trial transitions
app.patch("/api/bookings/:id/status", requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
        const userId = await getLocalUserId(client, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        // action: 'ACCEPT' | 'REJECT' | 'START_SESSION' | 'CONTINUE_TRIAL' | 'CANCEL' | 'COMPLETE'
        const { action, duration_minutes } = req.body;
        const mins = Math.max(1, Math.min(Number(duration_minutes) || 60, 480));

        await client.query("BEGIN");

        const existing = await client.query(
            `SELECT b.*, sl.title AS listing_title
             FROM bookings b
             JOIN service_listings sl ON sl.listing_id = b.listing_id
             WHERE b.booking_id = $1 LIMIT 1`,
            [req.params.id]
        );
        if (existing.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Booking not found" });
        }

        const bk = existing.rows[0];
        const isTeacher = bk.teacher_id === userId;
        const isLearner = bk.learner_id === userId;

        if (!isTeacher && !isLearner) {
            await client.query("ROLLBACK");
            return res.status(403).json({ success: false, message: "Not authorized for this booking" });
        }

        let nextStatus = bk.status;
        let updatedQuery = `UPDATE bookings SET status = $1, updated_at = NOW() WHERE booking_id = $2 RETURNING *`;
        let updatedParams = [nextStatus, bk.booking_id];

        if (action === "ACCEPT") {
            if (!isTeacher) throw new Error("Only the mentor can accept a booking request.");
            if (bk.booking_type === "TRIAL") {
                nextStatus = "TRIAL_ACTIVE";
                await client.query(
                    `UPDATE booking_trials
                     SET status = 'ACTIVE', trial_start = NOW(), trial_end = NOW() + INTERVAL '48 hours'
                     WHERE booking_id = $1`,
                    [bk.booking_id]
                );
                updatedParams = [nextStatus, bk.booking_id];
                await createNotification(
                    client,
                    bk.learner_id,
                    "48-Hour Trial Started!",
                    `Your 48h trial for "${bk.listing_title}" is now live.`,
                    "TRIAL_ACTIVE"
                );
            } else {
                // Start live session timer immediately upon acceptance
                nextStatus = "ACTIVE";
                updatedQuery = `
                    UPDATE bookings
                    SET status = $1,
                        start_time = NOW(),
                        end_time = NOW() + ($3 || ' minutes')::interval,
                        updated_at = NOW()
                    WHERE booking_id = $2
                    RETURNING *`;
                updatedParams = [nextStatus, bk.booking_id, String(mins)];
                await createNotification(
                    client,
                    bk.learner_id,
                    "Session Started!",
                    `Your mentor accepted and started "${bk.listing_title}". Live session timer is running.`,
                    "SESSION_ACTIVE"
                );
            }
        } else if (action === "START_SESSION") {
            nextStatus = "ACTIVE";
            updatedQuery = `
                UPDATE bookings
                SET status = $1,
                    start_time = NOW(),
                    end_time = NOW() + ($3 || ' minutes')::interval,
                    updated_at = NOW()
                WHERE booking_id = $2
                RETURNING *`;
            updatedParams = [nextStatus, bk.booking_id, String(mins)];
        } else if (action === "REJECT") {
            if (!isTeacher) throw new Error("Only the mentor can decline a request.");
            nextStatus = "REJECTED";
            updatedParams = [nextStatus, bk.booking_id];
            if (bk.booking_type === "TRIAL") {
                await client.query(
                    `UPDATE booking_trials SET status = 'CANCELLED', cancelled_at = NOW() WHERE booking_id = $1`,
                    [bk.booking_id]
                );
            }
            await createNotification(
                client,
                bk.learner_id,
                "Booking Declined",
                `The mentor could not accept your request for "${bk.listing_title}".`,
                "BOOKING_REJECTED"
            );
        } else if (action === "CONTINUE_TRIAL") {
            nextStatus = "ACTIVE";
            await client.query(
                `UPDATE booking_trials SET status = 'CONTINUED', continued_at = NOW() WHERE booking_id = $1`,
                [bk.booking_id]
            );
            updatedQuery = `
                UPDATE bookings
                SET status = $1,
                    start_time = NOW(),
                    end_time = NOW() + ($3 || ' minutes')::interval,
                    updated_at = NOW()
                WHERE booking_id = $2
                RETURNING *`;
            updatedParams = [nextStatus, bk.booking_id, String(mins)];
        } else if (action === "CANCEL") {
            nextStatus = "CANCELLED";
            updatedParams = [nextStatus, bk.booking_id];
            if (bk.booking_type === "TRIAL") {
                await client.query(
                    `UPDATE booking_trials SET status = 'CANCELLED', cancelled_at = NOW() WHERE booking_id = $1`,
                    [bk.booking_id]
                );
            }
        } else if (action === "COMPLETE") {
            nextStatus = "COMPLETED";
            updatedQuery = `
                UPDATE bookings
                SET status = $1,
                    end_time = COALESCE(LEAST(end_time, NOW()), NOW()),
                    updated_at = NOW()
                WHERE booking_id = $2
                RETURNING *`;
            updatedParams = [nextStatus, bk.booking_id];

            // Notify BOTH participants with role-specific payment & rating prompts
            await createNotification(
                client,
                bk.teacher_id,
                "Session Completed · Confirm Payment & Rate Learner",
                `"${bk.listing_title}" is complete. Confirm offline UPI/Cash receipt and leave a review for your learner.`,
                "SETTLEMENT"
            );
            await createNotification(
                client,
                bk.learner_id,
                "Session Completed · Log Payment & Rate Mentor",
                `"${bk.listing_title}" is complete. Record your UPI/Cash payment and rate your mentor.`,
                "SETTLEMENT"
            );
        } else {
            throw new Error("Unsupported booking action.");
        }

        const updated = await client.query(updatedQuery, updatedParams);

        await client.query("COMMIT");
        res.json({ success: true, booking: updated.rows[0] });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("PATCH /api/bookings/:id/status error:", error);
        res.status(400).json({ success: false, message: error.message || "Failed to update booking" });
    } finally {
        client.release();
    }
});

// ==================================================
// STAGE 3: OFFLINE PAYMENT RECORDING & TWO-WAY REVIEWS (FR-43 TO FR-53)
// ==================================================

// POST /api/bookings/:id/payment - Record & confirm offline UPI / CASH payment
app.post("/api/bookings/:id/payment", requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
        const userId = await getLocalUserId(client, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        const { actual_amount, payment_method } = req.body;
        const validMethods = ["CASH", "UPI", "OTHER"];
        if (!validMethods.includes(payment_method)) {
            return res.status(400).json({ success: false, message: "Payment method must be UPI, CASH, or OTHER." });
        }

        const numericActual = Number(actual_amount ?? 0);
        if (Number.isNaN(numericActual) || numericActual < 0) {
            return res.status(400).json({ success: false, message: "Actual amount must be 0 or greater." });
        }

        await client.query("BEGIN");

        const bkRes = await client.query(
            `SELECT b.*, sl.title AS listing_title
             FROM bookings b
             JOIN service_listings sl ON sl.listing_id = b.listing_id
             WHERE b.booking_id = $1 LIMIT 1`,
            [req.params.id]
        );
        if (bkRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Booking not found." });
        }

        const bk = bkRes.rows[0];
        if (bk.learner_id !== userId && bk.teacher_id !== userId) {
            await client.query("ROLLBACK");
            return res.status(403).json({ success: false, message: "Unauthorized for this booking." });
        }

        const { rows } = await client.query(
            `INSERT INTO payments (
                booking_id, expected_amount, actual_amount, payment_method, payment_status, confirmed_by, confirmed_at
             )
             VALUES ($1, $2, $3, $4, 'CONFIRMED', $5, NOW())
             ON CONFLICT (booking_id) DO UPDATE SET
                actual_amount = EXCLUDED.actual_amount,
                payment_method = EXCLUDED.payment_method,
                payment_status = 'CONFIRMED',
                confirmed_by = EXCLUDED.confirmed_by,
                confirmed_at = NOW(),
                updated_at = NOW()
             RETURNING *`,
            [bk.booking_id, bk.expected_amount, numericActual, payment_method, userId]
        );

        const otherPartyId = bk.teacher_id === userId ? bk.learner_id : bk.teacher_id;
        await createNotification(
            client,
            otherPartyId,
            "Offline Payment Confirmed",
            `₹${numericActual} (${payment_method}) was confirmed for "${bk.listing_title}".`,
            "PAYMENT_CONFIRMED"
        );

        await client.query("COMMIT");
        res.status(201).json({ success: true, payment: rows[0] });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("POST /api/bookings/:id/payment error:", error);
        res.status(500).json({ success: false, message: "Failed to record offline payment" });
    } finally {
        client.release();
    }
});

// POST /api/bookings/:id/review - Two-way rating & review with reputation recalculation
app.post("/api/bookings/:id/review", requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
        const reviewerId = await getLocalUserId(client, req.firebaseUser.uid);
        if (!reviewerId) return res.status(404).json({ success: false, message: "User not found" });

        const rating = Number(req.body.rating);
        const comment = req.body.comment?.trim() || "";

        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ success: false, message: "Rating must be an integer between 1 and 5." });
        }

        await client.query("BEGIN");

        const bkRes = await client.query(
            `SELECT * FROM bookings WHERE booking_id = $1 LIMIT 1`,
            [req.params.id]
        );
        if (bkRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Booking not found." });
        }

        const bk = bkRes.rows[0];
        if (bk.status !== "COMPLETED") {
            await client.query("ROLLBACK");
            return res.status(400).json({ success: false, message: "Reviews can only be submitted after session completion." });
        }

        const isTeacher = bk.teacher_id === reviewerId;
        const isLearner = bk.learner_id === reviewerId;
        if (!isTeacher && !isLearner) {
            await client.query("ROLLBACK");
            return res.status(403).json({ success: false, message: "Not authorized to review this booking." });
        }

        const revieweeId = isTeacher ? bk.learner_id : bk.teacher_id;

        const { rows } = await client.query(
            `INSERT INTO reviews (booking_id, reviewer_id, reviewee_id, rating, comment)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING *`,
            [bk.booking_id, reviewerId, revieweeId, rating, comment]
        );

        // Recalculate teaching_rating (if learner reviewed teacher) or learning_rating (if teacher reviewed learner)
        if (isLearner) {
            await client.query(
                `UPDATE user_profiles
                 SET teaching_rating = COALESCE((
                        SELECT ROUND(AVG(r.rating)::numeric, 2)
                        FROM reviews r
                        JOIN bookings b2 ON r.booking_id = b2.booking_id
                        WHERE r.reviewee_id = $1 AND b2.teacher_id = $1
                     ), 0),
                     teaching_review_count = (
                        SELECT COUNT(*)
                        FROM reviews r
                        JOIN bookings b2 ON r.booking_id = b2.booking_id
                        WHERE r.reviewee_id = $1 AND b2.teacher_id = $1
                     ),
                     updated_at = NOW()
                 WHERE user_id = $1`,
                [revieweeId]
            );
        } else {
            await client.query(
                `UPDATE user_profiles
                 SET learning_rating = COALESCE((
                        SELECT ROUND(AVG(r.rating)::numeric, 2)
                        FROM reviews r
                        JOIN bookings b2 ON r.booking_id = b2.booking_id
                        WHERE r.reviewee_id = $1 AND b2.learner_id = $1
                     ), 0),
                     learning_review_count = (
                        SELECT COUNT(*)
                        FROM reviews r
                        JOIN bookings b2 ON r.booking_id = b2.booking_id
                        WHERE r.reviewee_id = $1 AND b2.learner_id = $1
                     ),
                     updated_at = NOW()
                 WHERE user_id = $1`,
                [revieweeId]
            );
        }

        await createNotification(
            client,
            revieweeId,
            `New ${rating}★ Review Received`,
            comment ? `“${comment}”` : `You received a ${rating}-star rating from your recent session.`,
            "REVIEW"
        );

        await client.query("COMMIT");
        res.status(201).json({ success: true, review: rows[0] });
    } catch (error) {
        await client.query("ROLLBACK");
        if (error.code === "23505") {
            return res.status(409).json({ success: false, message: "You have already reviewed this session." });
        }
        console.error("POST /api/bookings/:id/review error:", error);
        res.status(500).json({ success: false, message: "Failed to submit review" });
    } finally {
        client.release();
    }
});

// ==================================================
// IN-APP NOTIFICATIONS (FR-54 TO FR-57)
// ==================================================

app.get("/api/notifications", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        const { rows } = await pool.query(
            `SELECT notification_id, title, message, notification_type, is_read, created_at
             FROM notifications
             WHERE user_id = $1
             ORDER BY created_at DESC
             LIMIT 25`,
            [userId]
        );
        res.json({ success: true, notifications: rows });
    } catch (error) {
        console.error("GET /api/notifications error:", error);
        res.status(500).json({ success: false, message: "Failed to fetch notifications" });
    }
});

app.patch("/api/notifications/read-all", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) return res.status(404).json({ success: false, message: "User not found" });

        await pool.query(
            `UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false`,
            [userId]
        );
        res.json({ success: true });
    } catch (error) {
        console.error("PATCH /api/notifications/read-all error:", error);
        res.status(500).json({ success: false, message: "Failed to mark notifications read" });
    }
});

// ==================================================
// STAGE 4: SAFETY REPORTING & ADMIN MODERATION
// ==================================================
app.use("/api", requireAuth, moderationRoutes);
app.use("/api", publicProfileRoutes);

// ==================================================
// CURRENT USER
// ==================================================

app.get("/api/me", requireAuth, async (req, res) => {
    try {
        const firebaseUser = req.firebaseUser;
        const firebaseUid = firebaseUser.uid;
        const isAdmin = isAuthorizedAdmin(firebaseUser);

        const existingUser = await pool.query(
            `SELECT * FROM users WHERE firebase_uid = $1 LIMIT 1`,
            [firebaseUid]
        );

        if (existingUser.rows.length > 0) {
            const user = existingUser.rows[0];

            const profileRes = await pool.query(
                "SELECT profile_id, profile_image_url, full_name, username FROM user_profiles WHERE user_id = $1 LIMIT 1",
                [user.id]
            );
            const hasProfile = profileRes.rows.length > 0;

            return res.json({
                success: true,
                user: {
                    ...user,
                    account_status: user.account_status || "ACTIVE",
                    isAdmin,
                    hasProfile,
                    profile: profileRes.rows[0] || null,
                },
                firebaseUser,
            });
        }

        const phoneNumber = firebaseUser.phone_number || null;
        const email = firebaseUser.email || null;
        const name = firebaseUser.name || email?.split("@")[0] || "Gyaan2Gain User";
        const image = firebaseUser.picture || null;

        const newUser = await pool.query(
            `
            INSERT INTO users (
                firebase_uid, phone_number, phone_verified, name, email, email_verified, image
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *
            `,
            [
                firebaseUid,
                phoneNumber,
                Boolean(phoneNumber),
                name,
                email,
                Boolean(email),
                image,
            ]
        );

        return res.status(201).json({
            success: true,
            message: "User created",
            user: {
                ...newUser.rows[0],
                account_status: newUser.rows[0].account_status || "ACTIVE",
                isAdmin,
                hasProfile: false,
            },
            firebaseUser,
        });
    } catch (error) {
        console.error("Current user error:", error);
        return res.status(500).json({ success: false, message: "Failed to get or create user" });
    }
});

app.get("/api/auth/me", requireAuth, async (req, res) => {
    res.json({ success: true, firebaseUser: req.firebaseUser });
});

app.use((error, req, res, next) => {
    console.error("Server error:", error);
    if (error.message?.startsWith("CORS:")) {
        return res.status(403).json({ success: false, message: "CORS origin not allowed" });
    }
    res.status(500).json({ success: false, message: "Internal server error" });
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
});