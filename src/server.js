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
// EXPRESS APP
// ==================================================

const app = express();

const PORT = process.env.PORT || 10000;


// ==================================================
// CORS
// ==================================================

const allowedOrigins = process.env.FRONTEND_URL
    ? process.env.FRONTEND_URL.split(",").map((url) => url.trim())
    : [];

app.use(
    cors({
        origin: (origin, callback) => {
            // Allow requests without an origin
            // such as Postman / curl / server-to-server requests
            if (!origin) {
                return callback(null, true);
            }

            if (allowedOrigins.includes(origin)) {
                return callback(null, true);
            }

            return callback(
                new Error("CORS: Origin not allowed")
            );
        },

        credentials: true,

        methods: [
            "GET",
            "POST",
            "PUT",
            "PATCH",
            "DELETE",
            "OPTIONS",
        ],

        allowedHeaders: [
            "Content-Type",
            "Authorization",
        ],
    })
);


// ==================================================
// BODY PARSER
// ==================================================

app.use(express.json());


// ==================================================
// FIREBASE AUTH MIDDLEWARE
// ==================================================

const requireAuth = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader) {
            return res.status(401).json({
                success: false,
                message: "Authorization token required",
            });
        }

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "Invalid authorization format",
            });
        }

        const idToken = authHeader.split("Bearer ")[1];

        if (!idToken) {
            return res.status(401).json({
                success: false,
                message: "Firebase ID token missing",
            });
        }

        // Verify token with Firebase
        const decodedToken = await firebaseAuth.verifyIdToken(idToken);

        // Store Firebase user information on request
        req.firebaseUser = decodedToken;

        next();

    } catch (error) {
        console.error("Firebase authentication error:", error);

        return res.status(401).json({
            success: false,
            message: "Invalid or expired Firebase token",
        });
    }
};


// ==================================================
// HEALTH CHECK
// ==================================================

app.get("/api/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");

        res.json({
            success: true,
            message: "Gyaan2Gain API is running",
            database: "connected",
        });

    } catch (error) {
        console.error("Database health check failed:", error);

        res.status(500).json({
            success: false,
            message: "API is running but database connection failed",
        });
    }
});


// ==================================================
// CURRENT USER
// ==================================================

app.get("/api/me", requireAuth, async (req, res) => {
    try {
        const firebaseUser = req.firebaseUser;

        const firebaseUid = firebaseUser.uid;
        const phoneNumber = firebaseUser.phone_number || null;
        const name = firebaseUser.name || null;
        const email = firebaseUser.email || null;
        const image = firebaseUser.picture || null;


        // ----------------------------------------------
        // Check if user already exists in our database
        // ----------------------------------------------

        const existingUser = await pool.query(
            `
            SELECT *
            FROM users
            WHERE firebase_uid = $1
            LIMIT 1
            `,
            [firebaseUid]
        );


        if (existingUser.rows.length > 0) {

            const user = existingUser.rows[0];

            return res.json({
                success: true,
                user,
                firebaseUser,
            });
        }


        // ----------------------------------------------
        // Create local user
        // ----------------------------------------------

        const newUser = await pool.query(
            `
            INSERT INTO users (
                firebase_uid,
                phone_number,
                phone_verified,
                name,
                email,
                email_verified,
                image
            )
            VALUES (
                $1,
                $2,
                true,
                $3,
                $4,
                $5,
                $6
            )
            RETURNING *
            `,
            [
                firebaseUid,
                phoneNumber,
                name || phoneNumber || "Gyaan2Gain User",
                email,
                Boolean(email),
                image,
            ]
        );


        return res.status(201).json({
            success: true,
            message: "User created",
            user: newUser.rows[0],
            firebaseUser,
        });

    } catch (error) {

        console.error("Current user error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to get or create user",
        });
    }
});


// ==================================================
// FIREBASE USER INFO
// ==================================================

app.get("/api/auth/me", requireAuth, async (req, res) => {
    res.json({
        success: true,
        firebaseUser: req.firebaseUser,
    });
});


// ==================================================
// 404
// ==================================================

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Route not found",
    });
});


// ==================================================
// GLOBAL ERROR HANDLER
// ==================================================

app.use((error, req, res, next) => {

    console.error("Server error:", error);

    if (error.message?.startsWith("CORS:")) {
        return res.status(403).json({
            success: false,
            message: "CORS origin not allowed",
        });
    }

    res.status(500).json({
        success: false,
        message: "Internal server error",
    });
});


// ==================================================
// START SERVER
// ==================================================

app.listen(PORT, "0.0.0.0", () => {

    console.log("");
    console.log("====================================");
    console.log("       GYAAN2GAIN BACKEND");
    console.log("====================================");
    console.log(`Server running on port ${PORT}`);
    console.log(`Health: /api/health`);
    console.log(`User:   /api/me`);
    console.log("Auth:   Firebase Authentication");
    console.log("====================================");
    console.log("");
});