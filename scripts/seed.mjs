import { fakerEN_IN as faker } from '@faker-js/faker';
import pg from 'pg';

const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const USER_COUNT = 500;
const BOOKING_COUNT = 600;
const BATCH_SIZE = 100;
const SHOULD_RESET = process.argv.includes('--reset');

async function batchInsert(client, table, columns, rows, conflictClause = '') {
  if (!rows.length) return [];
  const returned = [];
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const chunk = rows.slice(i, i + BATCH_SIZE);
    const values = [];
    const placeholders = chunk.map((row, rowIdx) => {
      const rowPlaceholders = columns.map((_, colIdx) => {
        values.push(row[colIdx]);
        return `$${rowIdx * columns.length + colIdx + 1}`;
      });
      return `(${rowPlaceholders.join(', ')})`;
    });
    const sql = `
      INSERT INTO ${table} (${columns.join(', ')})
      VALUES ${placeholders.join(', ')}
      ${conflictClause}
      RETURNING *;
    `;
    const res = await client.query(sql, values);
    returned.push(...res.rows);
  }
  return returned;
}

async function seed() {
  const client = await pool.connect();
  try {
    console.time('Total Seed Time');
    await client.query('BEGIN');

    if (SHOULD_RESET) {
      await client.query(`
        DELETE FROM public.payments
        WHERE booking_id IN (
          SELECT booking_id FROM public.bookings
          WHERE learner_id IN (SELECT id FROM public.users WHERE firebase_uid LIKE 'synthetic_uid_%')
             OR teacher_id IN (SELECT id FROM public.users WHERE firebase_uid LIKE 'synthetic_uid_%')
        );
      `);
      await client.query(`
        DELETE FROM public.bookings
        WHERE learner_id IN (SELECT id FROM public.users WHERE firebase_uid LIKE 'synthetic_uid_%')
           OR teacher_id IN (SELECT id FROM public.users WHERE firebase_uid LIKE 'synthetic_uid_%');
      `);
      await client.query(`DELETE FROM public.users WHERE firebase_uid LIKE 'synthetic_uid_%';`);
      console.log('Cleared existing synthetic accounts and related records.');
    }

    const { rows: allSkills } = await client.query(
      `SELECT skill_id, name FROM public.skills WHERE status = 'APPROVED' LIMIT 250`
    );
    if (allSkills.length < 10) {
      throw new Error('Not enough skills in DB. Ensure skills table is populated first.');
    }

    const { rows: existingRealUsers } = await client.query(
      `SELECT id, name FROM public.users WHERE firebase_uid IS NOT NULL AND firebase_uid NOT LIKE 'synthetic_uid_%'`
    );

    const userRows = [];
    const profileMeta = [];

    for (let i = 0; i < USER_COUNT; i++) {
      const idxTag = String(i + 1).padStart(4, '0');
      const firstName = faker.person.firstName();
      const lastName = faker.person.lastName();
      const fullName = `${firstName} ${lastName}`;
      const cleanFirst = firstName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'user';
      const cleanLast = lastName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'member';

      const username = `${cleanFirst}_${cleanLast}_${idxTag}`.slice(0, 50);
      const email = `${cleanFirst}.${cleanLast}.${idxTag}@gyaan2gain.test`;
      const phone = `+9198${String(10000000 + i).slice(-8)}`;
      const firebaseUid = `synthetic_uid_${idxTag}_${faker.string.alphanumeric(10)}`;
      const avatar = faker.image.avatar();
      const city = faker.location.city();

      userRows.push([fullName, email, true, phone, true, 'ACTIVE', firebaseUid, avatar]);
      profileMeta.push({ fullName, username, city, avatar });
    }

    console.log(`Inserting ${USER_COUNT} distinct user accounts into public.users...`);
    const insertedUsers = await batchInsert(
      client,
      'public.users',
      ['name', 'email', 'email_verified', 'phone_number', 'phone_verified', 'account_status', 'firebase_uid', 'image'],
      userRows
    );

    const profileRows = insertedUsers.map((u, idx) => {
      const meta = profileMeta[idx];
      const bio = faker.helpers.arrayElement([
        `Sharing practical skills & learning new crafts in ${meta.city}. Open to 48h trials!`,
        `Peer mentor by evening, curious learner by weekend. Let's exchange knowledge.`,
        `Helping beginners master fundamentals through hands-on 1-on-1 sessions in ${meta.city}.`,
        `Passionate about peer-to-peer learning, project building, and skill exchange.`,
      ]);
      return [
        u.id,
        meta.fullName,
        meta.username,
        bio,
        meta.avatar,
        meta.city,
        faker.number.float({ min: 3.8, max: 5.0, fractionDigits: 2 }),
        faker.number.float({ min: 4.0, max: 5.0, fractionDigits: 2 }),
        faker.number.int({ min: 1, max: 30 }),
        faker.number.int({ min: 1, max: 20 }),
      ];
    });

    await batchInsert(
      client,
      'public.user_profiles',
      ['user_id', 'full_name', 'username', 'bio', 'profile_image_url', 'city',
       'teaching_rating', 'learning_rating', 'teaching_review_count', 'learning_review_count'],
      profileRows
    );

    const userSkillRows = [];
    const availabilityRows = [];
    const listingRows = [];

    for (const u of insertedUsers) {
      const shuffled = faker.helpers.shuffle(allSkills);
      const teachSkills = shuffled.slice(0, 3);
      const learnSkills = shuffled.slice(3, 6);

      for (const skill of teachSkills) {
        userSkillRows.push([u.id, skill.skill_id, 'TEACH']);
        if (Math.random() < 0.6) {
          const pricingType = faker.helpers.arrayElement(['PER_HOUR', 'PER_SESSION', 'PER_DAY', 'FIXED']);
          const price = faker.helpers.arrayElement([0, 200, 300, 400, 500, 750, 1000]);
          const trialAvailable = faker.datatype.boolean();
          listingRows.push([
            u.id,
            skill.skill_id,
            `1-on-1 ${skill.name} Mentorship`.slice(0, 150),
            `Hands-on ${skill.name} guidance tailored to your pace. Includes live Q&A and practical exercises.`,
            pricingType,
            price,
            trialAvailable,
            'ACTIVE',
          ]);
        }
      }

      for (const skill of learnSkills) {
        userSkillRows.push([u.id, skill.skill_id, 'LEARN']);
      }

      const days = faker.helpers.arrayElements([0, 1, 2, 3, 4, 5, 6], 2);
      for (const day of days) {
        availabilityRows.push([u.id, day, '18:00:00', '21:00:00', true]);
      }
    }

    console.log(`Inserting ${userSkillRows.length} user_skills, ${availabilityRows.length} availability slots, ${listingRows.length} listings...`);
    await batchInsert(client, 'public.user_skills', ['user_id', 'skill_id', 'skill_type'], userSkillRows, 'ON CONFLICT DO NOTHING');
    await batchInsert(client, 'public.availability', ['user_id', 'day_of_week', 'start_time', 'end_time', 'is_available'], availabilityRows);
    const insertedListings = await batchInsert(
      client,
      'public.service_listings',
      ['provider_id', 'skill_id', 'title', 'description', 'pricing_type', 'price', 'trial_available', 'status'],
      listingRows
    );

    const allParticipants = [
      ...existingRealUsers,
      ...insertedUsers.map((u) => ({ id: u.id, name: u.name })),
    ];

    const bookingRows = [];
    for (let b = 0; b < BOOKING_COUNT && insertedListings.length > 0; b++) {
      const listing = faker.helpers.arrayElement(insertedListings);
      let learner = faker.helpers.arrayElement(allParticipants);
      while (learner.id === listing.provider_id) {
        learner = faker.helpers.arrayElement(allParticipants);
      }
      const bookingType = listing.trial_available && Math.random() > 0.45 ? 'TRIAL' : 'INSTANT';
      const status = faker.helpers.arrayElement(['REQUESTED', 'ACCEPTED', 'TRIAL_ACTIVE', 'COMPLETED']);
      bookingRows.push([
        listing.listing_id,
        learner.id,
        listing.provider_id,
        bookingType,
        status,
        listing.price,
        'Looking forward to our session!',
      ]);
    }

    const insertedBookings = await batchInsert(
      client,
      'public.bookings',
      ['listing_id', 'learner_id', 'teacher_id', 'booking_type', 'status', 'expected_amount', 'learner_notes'],
      bookingRows
    );

    const paymentRows = [];
    const reviewRows = [];

    for (const bk of insertedBookings) {
      if (bk.booking_type === 'TRIAL') {
        await client.query(
          `INSERT INTO public.booking_trials (booking_id, trial_start, trial_end, status)
           VALUES ($1, NOW(), NOW() + INTERVAL '48 hours', $2)`,
          [bk.booking_id, bk.status === 'TRIAL_ACTIVE' ? 'ACTIVE' : 'PENDING']
        );
      }
      if (bk.status === 'COMPLETED') {
        paymentRows.push([
          bk.booking_id,
          bk.expected_amount,
          bk.expected_amount,
          faker.helpers.arrayElement(['UPI', 'CASH']),
          'CONFIRMED',
          bk.teacher_id,
          new Date(),
        ]);
        reviewRows.push([bk.booking_id, bk.learner_id, bk.teacher_id, faker.number.int({ min: 4, max: 5 }), 'Clear, practical, and super helpful mentor!']);
        reviewRows.push([bk.booking_id, bk.teacher_id, bk.learner_id, 5, 'Punctual, curious, and great to teach.']);
      }
    }

    await batchInsert(
      client,
      'public.payments',
      ['booking_id', 'expected_amount', 'actual_amount', 'payment_method', 'payment_status', 'confirmed_by', 'confirmed_at'],
      paymentRows
    );
    await batchInsert(
      client,
      'public.reviews',
      ['booking_id', 'reviewer_id', 'reviewee_id', 'rating', 'comment'],
      reviewRows
    );

    await client.query('COMMIT');
    console.timeEnd('Total Seed Time');
    console.log(
      `Success! Created ${insertedUsers.length} distinct user accounts, ${insertedListings.length} listings, ${insertedBookings.length} bookings, ${paymentRows.length} payments, ${reviewRows.length} reviews.`
    );
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Seed failed and rolled back:', err);
  } finally {
    client.release();
    await pool.end();
  }
}

seed();
