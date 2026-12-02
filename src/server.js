import express from "express";
import cors from "cors";
import dotenv from "dotenv";

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

import { pool } from "./db.js";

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
// SERVICE LISTINGS (DISCOVER FEED)
// ==================================================

// GET /api/listings?category=Technology&search=react&trialOnly=true&limit=24&offset=0
app.get("/api/listings", async (req, res) => {
    try {
        const { category, search, trialOnly } = req.query;
        const limit = Math.min(Number(req.query.limit) || 24, 100);
        const offset = Math.max(Number(req.query.offset) || 0, 0);

        const params = [];
        const conditions = ["sl.status = 'ACTIVE'"];

        if (category && category !== "All Categories") {
            params.push(category);
            conditions.push(`COALESCE(c.name, 'Other') = $${params.length}`);
        }

        if (search && search.trim()) {
            params.push(`%${search.trim()}%`);
            conditions.push(
                `(sl.title ILIKE $${params.length} OR sl.description ILIKE $${params.length} OR s.name ILIKE $${params.length})`
            );
        }

        if (trialOnly === "true") {
            conditions.push("sl.trial_available = true");
        }

        params.push(limit, offset);

        const { rows } = await pool.query(
            `SELECT
                sl.listing_id,
                sl.provider_id,
                sl.skill_id,
                sl.title,
                sl.description,
                sl.pricing_type,
                sl.price,
                sl.trial_available,
                sl.status,
                s.name AS skill_name,
                COALESCE(c.name, 'Other') AS category_name,
                up.full_name AS provider_name,
                up.username AS provider_username,
                up.city AS provider_city,
                up.profile_image_url AS provider_avatar,
                up.teaching_rating,
                up.teaching_review_count
             FROM service_listings sl
             JOIN skills s ON sl.skill_id = s.skill_id
             LEFT JOIN categories c ON s.category_id = c.category_id
             LEFT JOIN user_profiles up ON sl.provider_id = up.user_id
             WHERE ${conditions.join(" AND ")}
             ORDER BY sl.created_at DESC
             LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params
        );

        res.json({ success: true, listings: rows });
    } catch (error) {
        console.error("GET /api/listings error:", error);
        res.status(500).json({ success: false, message: "Failed to load service listings" });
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

// GET /api/profile/me - Full profile, stats, skills, availability, & activity summary
app.get("/api/profile/me", requireAuth, async (req, res) => {
    try {
        const userId = await getLocalUserId(pool, req.firebaseUser.uid);
        if (!userId) {
            return res.status(404).json({ success: false, message: "User record not found" });
        }

        const [profileRes, skillsRes, availRes, bookingsRes, peersRes, reviewsRes] = await Promise.all([
            pool.query(
                `SELECT up.*, u.email, u.phone_number, u.image AS auth_image, u.created_at AS member_since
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
            // Peer network: other users who teach what I want to learn OR learn what I teach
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

// PATCH /api/profile/me - Update identity, bio, city, and SVG character avatar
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

// POST /api/profile/skills - Add TEACH or LEARN skill (existing or custom)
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

// DELETE /api/profile/skills/:id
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

// POST /api/profile/availability - Add weekly availability slot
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

// DELETE /api/profile/availability/:availabilityId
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
// CURRENT USER
// ==================================================

app.get("/api/me", requireAuth, async (req, res) => {
    try {
        const firebaseUser = req.firebaseUser;
        const firebaseUid = firebaseUser.uid;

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
            user: { ...newUser.rows[0], hasProfile: false },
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