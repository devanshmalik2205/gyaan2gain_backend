import fs from 'fs';
import csv from 'csv-parser';
import pg from 'pg';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

// Safely parse the database URL to remove the query parameter causing the SSL warning
let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=')) {
    try {
        const dbUrl = new URL(connectionString);
        dbUrl.searchParams.delete('sslmode');
        connectionString = dbUrl.toString();
    } catch (e) {
        console.warn("Failed to parse DATABASE_URL");
    }
}

const { Pool } = pg;
const pool = new Pool({
    connectionString: connectionString,
    ssl: { rejectUnauthorized: false } // Safely handles Neon's SSL requirement without warnings
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Point to the root directory for Merged_Occupations.csv
const CSV_FILE_PATH = path.join(__dirname, '..', 'Merged_Occupations.csv'); 

async function seedSkills() {
    console.log("Starting skills import from Merged_Occupations.csv...");
    
    if (!fs.existsSync(CSV_FILE_PATH)) {
        console.error(`❌ File not found at: ${CSV_FILE_PATH}`);
        process.exit(1);
    }

    const skillsSet = new Set();

    return new Promise((resolve, reject) => {
        fs.createReadStream(CSV_FILE_PATH)
            // headers: false tells the parser there is no header row, so it indexes by number
            .pipe(csv({ headers: false })) 
            .on('data', (row) => {
                // The skill name is in the first column (index 0)
                const skillName = row[0] ? row[0].trim() : null;
                if (skillName && skillName.length > 0) {
                    skillsSet.add(skillName);
                }
            })
            .on('end', async () => {
                const uniqueSkills = Array.from(skillsSet);
                console.log(`Parsed ${uniqueSkills.length} unique skills. Inserting into Neon database...`);
                
                if (uniqueSkills.length === 0) {
                    console.log("❌ No skills found. Please check your CSV file.");
                    process.exit(0);
                }

                const client = await pool.connect();
                let insertedCount = 0;
                let skippedCount = 0;

                try {
                    // Batch insertions (500 at a time) to prevent memory overload
                    const BATCH_SIZE = 500;
                    for (let i = 0; i < uniqueSkills.length; i += BATCH_SIZE) {
                        const batch = uniqueSkills.slice(i, i + BATCH_SIZE);
                        
                        const values = [];
                        let queryText = 'INSERT INTO skills (name, skill_type, status) VALUES ';
                        
                        batch.forEach((skill, index) => {
                            const offset = index * 3;
                            queryText += `($${offset + 1}, $${offset + 2}, $${offset + 3})`;
                            // Truncate to 250 characters as a final safety net
                            const safeSkill = skill.substring(0, 250); 
                            values.push(safeSkill, 'SYSTEM', 'APPROVED');
                            
                            if (index < batch.length - 1) {
                                queryText += ', ';
                            }
                        });
                        
                        queryText += ' ON CONFLICT (name) DO NOTHING';
                        
                        const res = await client.query(queryText, values);
                        insertedCount += res.rowCount;
                        skippedCount += (batch.length - res.rowCount);
                        
                        console.log(`Processed ${Math.min(i + BATCH_SIZE, uniqueSkills.length)} / ${uniqueSkills.length}...`);
                    }
                    
                    console.log(`\n✅ Success! Inserted ${insertedCount} new skills into the database.`);
                    console.log(`${skippedCount} skills were skipped (already existed).`);
                } catch (error) {
                    console.error("\n❌ Database insertion error:", error);
                    console.log("Hint: Ensure you ran the ALTER TABLE command in Neon to increase the column length!");
                } finally {
                    client.release();
                    pool.end();
                    resolve();
                }
            })
            .on('error', (error) => {
                console.error("Error reading the CSV file:", error);
                reject(error);
            });
    });
}

seedSkills();