import express from "express";
import { pool } from "../db.js";

const router = express.Router();

// GET /api/users/:userId/public-profile (FR-09, FR-23, FR-24)
router.get("/users/:userId/public-profile", async (req, res) => {
    try {
        const { userId } = req.params;

        const [userRes, skillsRes, availRes, listingsRes, reviewsRes] = await Promise.all([
            pool.query(
                `SELECT
                    u.id AS user_id,
                    COALESCE(up.full_name, u.name) AS full_name,
                    up.username,
                    up.bio,
                    up.city,
                    COALESCE(up.profile_image_url, u.image, 'svg:Afterclap.svg') AS profile_image_url,
                    COALESCE(up.teaching_rating, 0) AS teaching_rating,
                    COALESCE(up.learning_rating, 0) AS learning_rating,
                    COALESCE(up.teaching_review_count, 0) AS teaching_review_count,
                    COALESCE(up.learning_review_count, 0) AS learning_review_count,
                    u.created_at AS member_since
                 FROM users u
                 LEFT JOIN user_profiles up ON up.user_id = u.id
                 WHERE u.id = $1 AND u.account_status = 'ACTIVE'
                 LIMIT 1`,
                [userId]
            ),
            pool.query(
                `SELECT us.id, us.skill_id, us.skill_type, s.name
                 FROM user_skills us
                 JOIN skills s ON us.skill_id = s.skill_id
                 WHERE us.user_id = $1 AND s.status = 'APPROVED'
                 ORDER BY s.name ASC`,
                [userId]
            ),
            pool.query(
                `SELECT availability_id, day_of_week,
                        to_char(start_time, 'HH24:MI') AS start_time,
                        to_char(end_time, 'HH24:MI') AS end_time
                 FROM availability
                 WHERE user_id = $1 AND is_available = true
                 ORDER BY day_of_week ASC, start_time ASC`,
                [userId]
            ),
            pool.query(
                `SELECT sl.listing_id, sl.provider_id, sl.skill_id, sl.title, sl.description,
                        sl.pricing_type, sl.price, sl.trial_available, sl.status,
                        s.name AS skill_name, COALESCE(c.name, 'Other') AS category_name
                 FROM service_listings sl
                 JOIN skills s ON sl.skill_id = s.skill_id
                 LEFT JOIN categories c ON s.category_id = c.category_id
                 WHERE sl.provider_id = $1 AND sl.status = 'ACTIVE'
                 ORDER BY sl.created_at DESC`,
                [userId]
            ),
            pool.query(
                `SELECT r.review_id, r.rating, r.comment, r.created_at,
                        COALESCE(rp.full_name, ru.name) AS reviewer_name,
                        COALESCE(rp.profile_image_url, ru.image, 'svg:Afterclap.svg') AS reviewer_avatar
                 FROM reviews r
                 JOIN users ru ON r.reviewer_id = ru.id
                 LEFT JOIN user_profiles rp ON r.reviewer_id = rp.user_id
                 WHERE r.reviewee_id = $1
                 ORDER BY r.created_at DESC
                 LIMIT 8`,
                [userId]
            ),
        ]);

        if (userRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Mentor profile not found." });
        }

        res.json({
            success: true,
            profile: userRes.rows[0],
            teachSkills: skillsRes.rows.filter((s) => s.skill_type === "TEACH"),
            learnSkills: skillsRes.rows.filter((s) => s.skill_type === "LEARN"),
            availability: availRes.rows,
            listings: listingsRes.rows,
            reviews: reviewsRes.rows,
        });
    } catch (error) {
        console.error("GET /api/users/:userId/public-profile error:", error);
        res.status(500).json({ success: false, message: "Failed to load mentor profile" });
    }
});

export default router;