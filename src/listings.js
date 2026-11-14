import express from "express";
import { pool } from "./db.js";

const PRICING_TYPES = ["PER_HOUR", "PER_SESSION", "FIXED"];
const STATUSES = ["ACTIVE", "INACTIVE"];

// Finds OUR user id (users.id) from the logged-in Firebase user
async function getUserId(req) {
    const { rows } = await pool.query(
        "SELECT id FROM users WHERE firebase_uid = $1 LIMIT 1",
        [req.firebaseUser.uid]
    );
    return rows[0]?.id;
}

// Checks the data sent by the frontend. Returns an error message, or null if OK.
function validate(body, { partial = false } = {}) {
    const { title, pricing_type, price } = body;
    if (!partial || title !== undefined) {
        if (!title || title.trim().length < 3) return "Title is required (min 3 characters)";
        if (title.length > 150) return "Title is too long (max 150 characters)";
    }
    if (pricing_type !== undefined && !PRICING_TYPES.includes(pricing_type)) return "Invalid pricing type";
    if (price !== undefined && (isNaN(Number(price)) || Number(price) < 0)) return "Price must be 0 or more";
    return null;
}

// server.js passes requireAuth in, so we reuse the same Firebase login check
export default function createListingsRouter(requireAuth) {
    const router = express.Router();

    // ---------- READ: my listings ----------
    router.get("/mine", requireAuth, async (req, res) => {
        try {
            const userId = await getUserId(req);
            if (!userId) return res.status(404).json({ success: false, message: "User not found" });

            const { rows } = await pool.query(
                `SELECT l.*, s.name AS skill_name
                 FROM service_listings l
                 LEFT JOIN skills s ON s.skill_id = l.skill_id
                 WHERE l.provider_id = $1
                 ORDER BY l.created_at DESC`,
                [userId]
            );
            res.json({ success: true, listings: rows });
        } catch (error) {
            console.error("Fetch my listings error:", error);
            res.status(500).json({ success: false, message: "Failed to fetch listings" });
        }
    });

    // ---------- CREATE ----------
    router.post("/", requireAuth, async (req, res) => {
        try {
            const err = validate(req.body);
            if (err) return res.status(400).json({ success: false, message: err });

            const userId = await getUserId(req);
            if (!userId) return res.status(404).json({ success: false, message: "User not found" });

            const { skill_id, title, description, pricing_type, price, trial_available } = req.body;
            const { rows } = await pool.query(
                `INSERT INTO service_listings
                   (provider_id, skill_id, title, description, pricing_type, price, trial_available)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING *`,
                [userId, skill_id || null, title.trim(), description?.trim() || null,
                 pricing_type || "PER_HOUR", Number(price) || 0, Boolean(trial_available)]
            );
            res.status(201).json({ success: true, listing: rows[0] });
        } catch (error) {
            console.error("Create listing error:", error);
            res.status(500).json({ success: false, message: "Failed to create listing" });
        }
    });

    // ---------- EDIT (owner only) ----------
    router.patch("/:id", requireAuth, async (req, res) => {
        try {
            const err = validate(req.body, { partial: true });
            if (err) return res.status(400).json({ success: false, message: err });

            const userId = await getUserId(req);
            const { skill_id, title, description, pricing_type, price, trial_available } = req.body;

            const { rows } = await pool.query(
                `UPDATE service_listings SET
                    skill_id        = COALESCE($1, skill_id),
                    title           = COALESCE($2, title),
                    description     = COALESCE($3, description),
                    pricing_type    = COALESCE($4, pricing_type),
                    price           = COALESCE($5, price),
                    trial_available = COALESCE($6, trial_available),
                    updated_at      = NOW()
                 WHERE listing_id = $7 AND provider_id = $8
                 RETURNING *`,
                [skill_id ?? null, title?.trim() ?? null, description ?? null, pricing_type ?? null,
                 price ?? null, trial_available ?? null, req.params.id, userId]
            );
            if (!rows.length) return res.status(404).json({ success: false, message: "Listing not found or not yours" });
            res.json({ success: true, listing: rows[0] });
        } catch (error) {
            console.error("Edit listing error:", error);
            res.status(500).json({ success: false, message: "Failed to update listing" });
        }
    });

    // ---------- DEACTIVATE / ACTIVATE (owner only) ----------
    router.patch("/:id/status", requireAuth, async (req, res) => {
        try {
            const { status } = req.body;
            if (!STATUSES.includes(status)) {
                return res.status(400).json({ success: false, message: "Status must be ACTIVE or INACTIVE" });
            }
            const userId = await getUserId(req);
            const { rows } = await pool.query(
                `UPDATE service_listings SET status = $1, updated_at = NOW()
                 WHERE listing_id = $2 AND provider_id = $3
                 RETURNING *`,
                [status, req.params.id, userId]
            );
            if (!rows.length) return res.status(404).json({ success: false, message: "Listing not found or not yours" });
            res.json({ success: true, listing: rows[0] });
        } catch (error) {
            console.error("Change listing status error:", error);
            res.status(500).json({ success: false, message: "Failed to change status" });
        }
    });

    // ---------- DELETE (owner only) ----------
    router.delete("/:id", requireAuth, async (req, res) => {
        try {
            const userId = await getUserId(req);
            const result = await pool.query(
                "DELETE FROM service_listings WHERE listing_id = $1 AND provider_id = $2",
                [req.params.id, userId]
            );
            if (!result.rowCount) return res.status(404).json({ success: false, message: "Listing not found or not yours" });
            res.json({ success: true, message: "Listing deleted" });
        } catch (error) {
            // 23503 = some booking still points to this listing
            if (error.code === "23503") {
                return res.status(409).json({ success: false, message: "This listing has bookings, so it can't be deleted. Deactivate it instead." });
            }
            console.error("Delete listing error:", error);
            res.status(500).json({ success: false, message: "Failed to delete listing" });
        }
    });

    return router;
}
