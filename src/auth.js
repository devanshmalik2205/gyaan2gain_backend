import { betterAuth } from "better-auth";
import { phoneNumber } from "better-auth/plugins";
import pg from "pg";
import dotenv from "dotenv";

dotenv.config();

const { Pool } = pg;

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
});

export const auth = betterAuth({
    database: pool,

    appName: "Gyaan2Gain",

    baseURL: process.env.BETTER_AUTH_URL,

    secret: process.env.BETTER_AUTH_SECRET,

    trustedOrigins: [
        process.env.FRONTEND_URL,
    ],

    user: {
        modelName: "users",

        fields: {
            name: "name",
            email: "email",
            emailVerified: "email_verified",
            image: "image",
            createdAt: "created_at",
            updatedAt: "updated_at",
        },
    },

    session: {
        modelName: "sessions",

        fields: {
            userId: "user_id",
            expiresAt: "expires_at",
            createdAt: "created_at",
            updatedAt: "updated_at",
        },
    },

    account: {
        modelName: "accounts",

        fields: {
            userId: "user_id",
            createdAt: "created_at",
            updatedAt: "updated_at",
        },
    },

    verification: {
        modelName: "verifications",

        fields: {
            expiresAt: "expires_at",
            createdAt: "created_at",
            updatedAt: "updated_at",
        },
    },

    advanced: {
        database: {
            generateId: "uuid",
        },
    },

    plugins: [
        phoneNumber({
            schema: {
                user: {
                    fields: {
                        phoneNumber: "phone_number",
                        phoneNumberVerified: "phone_verified",
                    },
                },
            },

            sendOTP: async ({ phoneNumber, code }) => {
                console.log("");
                console.log("====================================");
                console.log("          GYAAN2GAIN OTP");
                console.log("====================================");
                console.log("Phone:", phoneNumber);
                console.log("OTP:", code);
                console.log("====================================");
                console.log("");
            },

            signUpOnVerification: {
                getTempEmail: (phoneNumber) => {
                    const cleanNumber = phoneNumber.replace(/\D/g, "");

                    return `${cleanNumber}@gyaan2gain.local`;
                },

                getTempName: (phoneNumber) => {
                    return phoneNumber;
                },
            },

            otpLength: 6,
            expiresIn: 300,
            allowedAttempts: 3,
        }),
    ],
});