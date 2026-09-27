import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { toNodeHandler, fromNodeHeaders } from "better-auth/node";

import { auth } from "./auth.js";
import { pool } from "./db.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// --------------------------------------------------
// CORS
// --------------------------------------------------

app.use(
    cors({
        origin: process.env.FRONTEND_URL,
        credentials: true,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    })
);

// --------------------------------------------------
// BETTER AUTH
// IMPORTANT: Must come before express.json()
// --------------------------------------------------

app.all("/api/auth/*splat", toNodeHandler(auth));

// --------------------------------------------------
// BODY PARSER
// --------------------------------------------------

app.use(express.json());

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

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

// --------------------------------------------------
// CURRENT USER
// --------------------------------------------------

app.get("/api/me", async (req, res) => {
    try {
        const session = await auth.api.getSession({
            headers: fromNodeHeaders(req.headers),
        });

        if (!session) {
            return res.status(401).json({
                success: false,
                message: "Not authenticated",
            });
        }

        res.json({
            success: true,
            user: session.user,
            session: session.session,
        });
    } catch (error) {
        console.error("Session error:", error);

        res.status(500).json({
            success: false,
            message: "Failed to get session",
        });
    }
});

// --------------------------------------------------
// 404
// --------------------------------------------------

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Route not found",
    });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, () => {
    console.log("");
    console.log("====================================");
    console.log("       GYAAN2GAIN BACKEND");
    console.log("====================================");
    console.log(`Server: http://localhost:${PORT}`);
    console.log(`Health: http://localhost:${PORT}/api/health`);
    console.log(`Auth:   http://localhost:${PORT}/api/auth`);
    console.log("====================================");
    console.log("");
});