import express from "express";
import cors from "cors";
import dotenv from "dotenv";

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

import { pool } from "./db.js";
import createListingsRouter from "./listings.js";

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

// FIX: Ensure localhost is always allowed for local development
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
// SKILLS FETCHING (FOR ONBOARDING)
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
        const { fullName, username, bio, city, teachSkills, learnSkills } = req.body;

        await client.query('BEGIN');

        // 1. Get the local user ID
        const userRes = await client.query('SELECT id FROM users WHERE firebase_uid = $1 LIMIT 1', [firebaseUid]);
        if (userRes.rows.length === 0) throw new Error("User not found");
        const userId = userRes.rows[0].id;

        // 2. Insert into user_profiles
        await client.query(`
            INSERT INTO user_profiles (user_id, full_name, username, bio, city)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (user_id) DO UPDATE 
            SET full_name = EXCLUDED.full_name, username = EXCLUDED.username, bio = EXCLUDED.bio, city = EXCLUDED.city
        `, [userId, fullName, username, bio, city]);

        // Helper function to process skills (handles dynamic user-added skills)
        const processSkills = async (skills, skillType) => {
            if (!skills || !skills.length) return;
            
            for (const skill of skills) {
                let actualSkillId = skill.id;
                
                // If it's a custom skill added by the user, dynamically insert it into the DB
                if (skill.isCustom) {
                    // Check if it miraculously exists by name to avoid duplicates
                    const existing = await client.query('SELECT skill_id FROM skills WHERE lower(name) = lower($1)', [skill.name]);
                    if (existing.rows.length > 0) {
                        actualSkillId = existing.rows[0].skill_id;
                    } else {
                        // Insert new custom skill into the skills table
                        const newSkill = await client.query(`
                            INSERT INTO skills (name, skill_type, status, created_by)
                            VALUES ($1, 'USER', 'APPROVED', $2)
                            RETURNING skill_id
                        `, [skill.name, userId]);
                        actualSkillId = newSkill.rows[0].skill_id;
                    }
                }

                // Safely insert into user_skills mapping
                await client.query(`
                    INSERT INTO user_skills (user_id, skill_id, skill_type) 
                    VALUES ($1, $2, $3)
                    ON CONFLICT (user_id, skill_id, skill_type) DO NOTHING
                `, [userId, actualSkillId, skillType]);
            }
        };

        // 3. Process Skills
        await processSkills(teachSkills, 'TEACH');
        await processSkills(learnSkills, 'LEARN');

        await client.query('COMMIT');
        res.json({ success: true, message: "Profile setup complete" });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error("Onboarding error:", error);
        res.status(500).json({ success: false, message: error.message || "Failed to save profile" });
    } finally {
        client.release();
    }
});

// ==================================================
// CURRENT USER
// ==================================================

app.get("/api/me", requireAuth, async (req, res) => {
    try {
        const firebaseUser = req.firebaseUser;
        const firebaseUid = firebaseUser.uid;
        
        // Check if user already exists in our database
        const existingUser = await pool.query(
            `SELECT * FROM users WHERE firebase_uid = $1 LIMIT 1`,
            [firebaseUid]
        );

        if (existingUser.rows.length > 0) {
            const user = existingUser.rows[0];

            // Check if profile exists
            const profileRes = await pool.query('SELECT profile_id FROM user_profiles WHERE user_id = $1 LIMIT 1', [user.id]);
            const hasProfile = profileRes.rows.length > 0;

            return res.json({
                success: true,
                user: { ...user, hasProfile },
                firebaseUser,
            });
        }

        // Create local user if they don't exist
        const phoneNumber = firebaseUser.phone_number || null;
        const email = firebaseUser.email || null;
        const name = firebaseUser.name || email?.split('@')[0] || "Gyaan2Gain User";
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

app.use("/api/listings", createListingsRouter(requireAuth));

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