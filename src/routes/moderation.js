import express from "express";
import { pool } from "../db.js";

const router = express.Router();

// Comma-separated authorized admin emails in .env (with project owner fallback)
const ADMIN_EMAILS = (
    process.env.ADMIN_EMAILS ||
    "devanshmalik2205@gmail.com,devansh.malik.24cse@bmu.edu.in"
)
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

const ADMIN_UIDS = (process.env.ADMIN_UIDS || "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);

export function isAuthorizedAdmin(firebaseUser) {
    if (!firebaseUser) return false;
    const email = firebaseUser.email?.toLowerCase() || "";
    return ADMIN_EMAILS.includes(email) || ADMIN_UIDS.includes(firebaseUser.uid);
}

async function getLocalUserId(firebaseUid) {
    const res = await pool.query(
        "SELECT id FROM users WHERE firebase_uid = $1 LIMIT 1",
        [firebaseUid]
    );
    return res.rows[0]?.id || null;
}

const requireAdmin = (req, res, next) => {
    if (!isAuthorizedAdmin(req.firebaseUser)) {
        return res.status(403).json({
            success: false,
            message: "Restricted: Authorized administrator access required.",
        });
    }
    next();
};

// ==================================================
// USER REPORTING (FR-58, FR-59)
// ==================================================

// POST /api/reports - Submit a report on a user, listing, or booking
router.post("/reports", async (req, res) => {
    try {
        const reportedBy = await getLocalUserId(req.firebaseUser.uid);
        if (!reportedBy) {
            return res.status(404).json({ success: false, message: "User record not found" });
        }

        const { reported_user_id, listing_id, booking_id, reason, description } = req.body;
        if (!reason || !reason.trim()) {
            return res.status(400).json({ success: false, message: "Please select or enter a report reason." });
        }
        if (!reported_user_id && !listing_id && !booking_id) {
            return res.status(400).json({ success: false, message: "A target user, listing, or booking is required." });
        }

        const { rows } = await pool.query(
            `INSERT INTO reports (
                reported_by, reported_user_id, listing_id, booking_id, reason, description, status
             )
             VALUES ($1, $2, $3, $4, $5, $6, 'OPEN')
             RETURNING *`,
            [
                reportedBy,
                reported_user_id || null,
                listing_id || null,
                booking_id || null,
                reason.trim(),
                description?.trim() || "",
            ]
        );

        res.status(201).json({ success: true, report: rows[0] });
    } catch (error) {
        console.error("POST /api/reports error:", error);
        res.status(500).json({ success: false, message: "Failed to submit report" });
    }
});

// ==================================================
// ADMIN MODERATION ENDPOINTS (FR-60, FR-61, FR-62)
// ==================================================

// GET /api/admin/reports - View all reports with reporter, target user, and listing details
router.get("/admin/reports", requireAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT
                r.*,
                COALESCE(rep_p.full_name, rep_u.name) AS reporter_name,
                rep_u.email AS reporter_email,
                COALESCE(tgt_p.full_name, tgt_u.name) AS target_user_name,
                tgt_u.email AS target_user_email,
                tgt_u.account_status AS target_account_status,
                sl.title AS listing_title,
                sl.status AS listing_status
            FROM reports r
            JOIN users rep_u ON r.reported_by = rep_u.id
            LEFT JOIN user_profiles rep_p ON r.reported_by = rep_p.user_id
            LEFT JOIN users tgt_u ON r.reported_user_id = tgt_u.id
            LEFT JOIN user_profiles tgt_p ON r.reported_user_id = tgt_p.user_id
            LEFT JOIN service_listings sl ON r.listing_id = sl.listing_id
            ORDER BY
                CASE r.status
                    WHEN 'OPEN' THEN 1
                    WHEN 'UNDER_REVIEW' THEN 2
                    ELSE 3
                END,
                r.created_at DESC
        `);

        res.json({ success: true, reports: rows });
    } catch (error) {
        console.error("GET /api/admin/reports error:", error);
        res.status(500).json({ success: false, message: "Failed to fetch reports" });
    }
});

// PATCH /api/admin/reports/:id - Transition report status & optionally pause/delete listing or suspend/unsuspend user
router.patch("/admin/reports/:id", requireAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        const reportId = req.params.id;
        const { status, action } = req.body || {};
        const validStatuses = ["OPEN", "UNDER_REVIEW", "RESOLVED", "DISMISSED"];
        const normalizedStatus = String(status || "").toUpperCase();
        const nextStatus = validStatuses.includes(normalizedStatus)
            ? normalizedStatus
            : "RESOLVED";

        await client.query("BEGIN");

        const existingRes = await client.query(
            `SELECT * FROM reports WHERE report_id = $1 LIMIT 1`,
            [reportId]
        );

        if (existingRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Report not found." });
        }

        const repRes = await client.query(
            `UPDATE reports
             SET status = $1
             WHERE report_id = $2
             RETURNING *`,
            [nextStatus, reportId]
        );

        const report = repRes.rows[0];

        // Optional enforcement actions (only applied when target ID is present)
        if (action === "PAUSE_LISTING" && report.listing_id) {
            await client.query(
                `UPDATE service_listings SET status = 'PAUSED' WHERE listing_id = $1`,
                [report.listing_id]
            );
        } else if (action === "DELETE_LISTING" && report.listing_id) {
            await client.query(
                `UPDATE service_listings SET status = 'DELETED' WHERE listing_id = $1`,
                [report.listing_id]
            );
        } else if (action === "SUSPEND_USER" && report.reported_user_id) {
            await client.query(
                `UPDATE users SET account_status = 'SUSPENDED' WHERE id = $1`,
                [report.reported_user_id]
            );
            // Also pause the suspended user's active listings
            await client.query(
                `UPDATE service_listings SET status = 'PAUSED' WHERE provider_id = $1 AND status = 'ACTIVE'`,
                [report.reported_user_id]
            );
        } else if (
            (action === "UNSUSPEND_USER" || action === "ACTIVATE_USER") &&
            report.reported_user_id
        ) {
            await client.query(
                `UPDATE users SET account_status = 'ACTIVE' WHERE id = $1`,
                [report.reported_user_id]
            );
        }

        await client.query("COMMIT");
        res.json({
            success: true,
            report,
            report_id: report.report_id,
            status: nextStatus,
            action: action || null,
        });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("PATCH /api/admin/reports/:id error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to update report",
            error: error.message,
        });
    } finally {
        client.release();
    }
});

// GET /api/admin/skills - View USER-created skills for moderation (FR-14, FR-61)
router.get("/admin/skills", requireAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT
                s.skill_id,
                s.name,
                s.skill_type,
                s.status,
                s.created_at,
                COALESCE(up.full_name, u.name, 'System') AS creator_name,
                u.email AS creator_email
            FROM skills s
            LEFT JOIN users u ON s.created_by = u.id
            LEFT JOIN user_profiles up ON s.created_by = up.user_id
            WHERE s.skill_type = 'USER'
            ORDER BY s.created_at DESC
        `);

        res.json({ success: true, skills: rows });
    } catch (error) {
        console.error("GET /api/admin/skills error:", error);
        res.status(500).json({ success: false, message: "Failed to fetch user skills" });
    }
});

// PATCH /api/admin/skills/:id - Approve or reject a USER-created skill
router.patch("/admin/skills/:id", requireAdmin, async (req, res) => {
    try {
        const { status } = req.body; // 'APPROVED' | 'REJECTED' | 'PENDING'
        if (!["APPROVED", "REJECTED", "PENDING"].includes(status)) {
            return res.status(400).json({ success: false, message: "Invalid skill status." });
        }

        const { rows } = await pool.query(
            `UPDATE skills SET status = $1 WHERE skill_id = $2 RETURNING *`,
            [status, req.params.id]
        );

        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: "Skill not found." });
        }

        res.json({ success: true, skill: rows[0] });
    } catch (error) {
        console.error("PATCH /api/admin/skills/:id error:", error);
        res.status(500).json({ success: false, message: "Failed to moderate skill" });
    }
});

export default router;