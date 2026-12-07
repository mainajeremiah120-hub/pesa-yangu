"use strict";
const express      = require("express");
const bcrypt       = require("bcryptjs");
const jwt          = require("jsonwebtoken");
const crypto       = require("crypto");
const nodemailer   = require("nodemailer");
const { z }        = require("zod");
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require("@simplewebauthn/server");
const { query, withTransaction } = require("../models/db");
const { requireAuth } = require("../middleware/auth");
const { seed }     = require("../services/defaultCategories");
const { acceptInvite } = require("./household");
const logger       = require("../services/logger");
const { getPasskeyConfig } = require("../lib/passkeys");

const mailer = nodemailer.createTransport({
  host:   process.env.SMTP_HOST,
  port:   parseInt(process.env.SMTP_PORT || "587"),
  secure: process.env.SMTP_SECURE === "true",
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});

async function sendResetEmail(to, resetUrl) {
  await mailer.sendMail({
    from:    process.env.SMTP_FROM || "Pesa Yangu <noreply@pesayangu.africa>",
    to,
    subject: "Reset your Pesa Yangu password",
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#0B1120;color:#E2E8F0;border-radius:16px">
        <div style="text-align:center;margin-bottom:24px">
          <div style="display:inline-block;width:48px;height:48px;background:linear-gradient(135deg,#00D4AA,#3B82F6);border-radius:12px;font-size:22px;line-height:48px;text-align:center">◈</div>
          <h2 style="margin:12px 0 4px;font-size:20px;color:#fff">Reset your password</h2>
          <p style="margin:0;color:#94A3B8;font-size:13px">Pesa Yangu · Smart personal finance for Kenya</p>
        </div>
        <p style="color:#CBD5E1;font-size:14px;line-height:1.6">We received a request to reset the password for your account. Click the button below to set a new password. This link expires in <strong>1 hour</strong>.</p>
        <div style="text-align:center;margin:28px 0">
          <a href="${resetUrl}" style="display:inline-block;background:#00D4AA;color:#0B1120;padding:14px 32px;border-radius:12px;font-weight:700;font-size:15px;text-decoration:none">Reset Password</a>
        </div>
        <p style="color:#64748B;font-size:12px;text-align:center">If you didn't request this, you can ignore this email — your password won't change.<br>Link expires at ${new Date(Date.now()+3600000).toUTCString()}</p>
      </div>`,
  });
}

async function sendWelcomeEmail(to, fullName) {
  const safeName = fullName.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
  const appUrl = process.env.FRONTEND_URL || "https://pesayangu.africa";

  await mailer.sendMail({
    from:    process.env.SMTP_FROM || "Pesa Yangu <noreply@pesayangu.africa>",
    to,
    subject: "Welcome to Pesa Yangu",
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#0B1120;color:#E2E8F0;border-radius:16px">
        <div style="text-align:center;margin-bottom:24px">
          <div style="display:inline-block;width:48px;height:48px;background:linear-gradient(135deg,#00D4AA,#3B82F6);border-radius:12px;font-size:22px;line-height:48px;text-align:center">◈</div>
          <h2 style="margin:12px 0 4px;font-size:20px;color:#fff">Welcome to Pesa Yangu, ${safeName}!</h2>
          <p style="margin:0;color:#94A3B8;font-size:13px">Smart personal finance for Kenya</p>
        </div>
        <p style="color:#CBD5E1;font-size:14px;line-height:1.6">Your account is ready. Start by adding your wallets and bank accounts, then track your spending, budgets and savings goals in one place.</p>
        <div style="text-align:center;margin:28px 0">
          <a href="${appUrl}" style="display:inline-block;background:#00D4AA;color:#0B1120;padding:14px 32px;border-radius:12px;font-weight:700;font-size:15px;text-decoration:none">Open Pesa Yangu</a>
        </div>
        <p style="color:#64748B;font-size:12px;text-align:center">We're glad you're here.</p>
      </div>`,
  });
}

const router = express.Router();

const signAccess  = (id) => jwt.sign({ sub:id }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_ACCESS_EXPIRES  || "15m" });
const signRefresh = (id) => jwt.sign({ sub:id }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_REFRESH_EXPIRES || "30d" });
const hashTok     = (t)  => crypto.createHash("sha256").update(t).digest("hex");
const dummyPinHash = bcrypt.hashSync("000000", 12);

async function createSession(userId) {
  const { rows } = await query(
    `SELECT id,email,full_name,plan,role,budget_mode,household_id,
            (pin_hash IS NOT NULL) AS has_pin
     FROM users WHERE id=$1`,
    [userId]
  );
  const user = rows[0];
  const accessToken = signAccess(userId);
  const refreshToken = signRefresh(userId);
  await query(
    `INSERT INTO refresh_tokens (user_id,token_hash,expires_at)
     VALUES ($1,$2, NOW() + INTERVAL '30 days')`,
    [userId, hashTok(refreshToken)]
  );
  return { user, accessToken, refreshToken };
}

async function saveChallenge(challenge, userId, purpose) {
  await query("DELETE FROM passkey_challenges WHERE expires_at < NOW()", []);
  await query(
    `INSERT INTO passkey_challenges (challenge,user_id,purpose,expires_at)
     VALUES ($1,$2,$3,NOW() + INTERVAL '5 minutes')`,
    [challenge, userId, purpose]
  );
}

async function consumeChallenge(challenge, userId, purpose) {
  const { rows } = await query(
    `DELETE FROM passkey_challenges
     WHERE challenge=$1 AND user_id IS NOT DISTINCT FROM $2
       AND purpose=$3 AND expires_at > NOW()
     RETURNING challenge`,
    [challenge, userId, purpose]
  );
  return rows.length > 0;
}

// POST /auth/register
router.post("/register", async (req, res, next) => {
  try {
    const { email, password, full_name, invite_code } = z.object({
      email:       z.string().email().max(254),
      password:    z.string().min(8, "Password must be at least 8 characters").max(128),
      full_name:   z.string().min(1).max(100).trim(),
      invite_code: z.string().trim().min(1).max(20).optional(),
    }).parse(req.body);

    const existing = await query("SELECT id FROM users WHERE email=$1", [email.toLowerCase()]);
    if (existing.rows.length)
      return res.status(409).json({ error: "An account with that email already exists." });

    const password_hash = await bcrypt.hash(password, 12);

    const user = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, full_name)
         VALUES ($1,$2,$3) RETURNING id, email, full_name, plan, role, budget_mode, household_id, false AS has_pin`,
        [email.toLowerCase(), password_hash, full_name]
      );
      const newUser = rows[0];
      if (invite_code) {
        // Joining a household immediately — skip the default category
        // seed entirely rather than seed-then-delete, and let acceptInvite
        // validate the code/household in the same transaction as account
        // creation, so a bad code fails registration cleanly with a clear
        // error instead of silently creating an unwanted solo account.
        const householdId = await acceptInvite(client, newUser.id, invite_code.toUpperCase());
        newUser.household_id = householdId;
      } else {
        await seed(client, newUser.id);
      }
      return newUser;
    });

    const accessToken  = signAccess(user.id);
    const refreshToken = signRefresh(user.id);
    await query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
       VALUES ($1,$2, NOW() + INTERVAL '30 days')`,
      [user.id, hashTok(refreshToken)]
    );

    logger.info({ msg: "User registered", userId: user.id });
    if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      try {
        await sendWelcomeEmail(user.email, user.full_name);
      } catch (mailErr) {
        logger.error({ msg: "Failed to send welcome email", userId: user.id, error: mailErr.message });
      }
    } else {
      logger.warn({ msg: "Welcome email skipped because SMTP is not configured", userId: user.id });
    }
    res.status(201).json({ user, accessToken, refreshToken });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// POST /auth/login
router.post("/login", async (req, res, next) => {
  try {
    const { email, password } = z.object({
      email:    z.string().email().max(254),
      password: z.string().min(1).max(128),
    }).parse(req.body);

    const { rows } = await query(
      "SELECT id,email,full_name,plan,role,budget_mode,household_id,password_hash,(pin_hash IS NOT NULL) AS has_pin FROM users WHERE email=$1",
      [email.toLowerCase()]
    );
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash)))
      return res.status(401).json({ error: "Invalid email or password." });

    const accessToken  = signAccess(user.id);
    const refreshToken = signRefresh(user.id);
    await query(
      `INSERT INTO refresh_tokens (user_id,token_hash,expires_at)
       VALUES ($1,$2, NOW() + INTERVAL '30 days')`,
      [user.id, hashTok(refreshToken)]
    );

    const { password_hash: _, ...safe } = user;
    res.json({ user: safe, accessToken, refreshToken });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// POST /auth/login-pin — PIN is an alternate account sign-in credential.
router.post("/login-pin", async (req, res, next) => {
  try {
    const { email, pin } = z.object({
      email: z.string().email().max(254),
      pin: z.string().regex(/^\d{4,6}$/, "PIN must be 4-6 digits"),
    }).parse(req.body);
    const { rows } = await query(
      `SELECT id,pin_hash FROM users WHERE email=$1`,
      [email.toLowerCase()]
    );
    const user = rows[0];
    const pinMatches = await bcrypt.compare(pin, user?.pin_hash || dummyPinHash);
    if (!user?.pin_hash || !pinMatches)
      return res.status(401).json({ error: "Invalid email or PIN." });
    res.json(await createSession(user.id));
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// GET /auth/passkeys — list this account's registered authenticators.
router.get("/passkeys", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT credential_id,device_name,created_at,last_used_at
       FROM passkey_credentials WHERE user_id=$1 ORDER BY created_at`,
      [req.user.id]
    );
    res.json({ passkeys: rows });
  } catch (err) { next(err); }
});

// POST /auth/passkeys/registration-options — password confirmation is required
// before adding a new sign-in method to the account.
router.post("/passkeys/registration-options", requireAuth, async (req, res, next) => {
  try {
    const { current_password } = z.object({ current_password: z.string().min(1) }).parse(req.body);
    const { rows: userRows } = await query("SELECT password_hash,email,full_name FROM users WHERE id=$1", [req.user.id]);
    if (!userRows.length || !(await bcrypt.compare(current_password, userRows[0].password_hash)))
      return res.status(401).json({ error: "Incorrect password" });

    const { rpID } = getPasskeyConfig();
    const { rows: existing } = await query(
      "SELECT credential_id,transports FROM passkey_credentials WHERE user_id=$1",
      [req.user.id]
    );
    const options = await generateRegistrationOptions({
      rpName: "Pesa Yangu",
      rpID,
      userID: Buffer.from(req.user.id),
      userName: userRows[0].email,
      userDisplayName: userRows[0].full_name,
      attestationType: "none",
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        residentKey: "required",
        userVerification: "required",
      },
      excludeCredentials: existing.map((credential) => ({
        id: credential.credential_id,
        transports: credential.transports,
      })),
    });
    await saveChallenge(options.challenge, req.user.id, "registration");
    res.json({ options });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// POST /auth/passkeys/verify-registration
router.post("/passkeys/verify-registration", requireAuth, async (req, res, next) => {
  try {
    const { challenge, credential, device_name } = z.object({
      challenge: z.string().min(1),
      credential: z.record(z.unknown()),
      device_name: z.string().trim().min(1).max(64).optional(),
    }).parse(req.body);
    if (!await consumeChallenge(challenge, req.user.id, "registration"))
      return res.status(400).json({ error: "Passkey setup expired. Please try again." });

    const { origins, rpID } = getPasskeyConfig();
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: credential,
        expectedChallenge: challenge,
        expectedOrigin: origins,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
    } catch (err) {
      logger.warn({ msg: "Passkey registration verification failed", userId: req.user.id, error: err.message });
      return res.status(400).json({ error: "Passkey verification failed. Please try again." });
    }
    if (!verification.verified || !verification.registrationInfo)
      return res.status(400).json({ error: "Passkey verification failed. Please try again." });

    const { credential: registered } = verification.registrationInfo;
    try {
      await query(
        `INSERT INTO passkey_credentials (credential_id,user_id,public_key,counter,transports,device_name)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          registered.id,
          req.user.id,
          Buffer.from(registered.publicKey).toString("base64url"),
          registered.counter,
          registered.transports || [],
          device_name || "This device",
        ]
      );
    } catch (err) {
      if (err.code === "23505") return res.status(409).json({ error: "This passkey is already registered." });
      throw err;
    }
    res.status(201).json({ ok: true });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// POST /auth/passkeys/authentication-options
router.post("/passkeys/authentication-options", async (_req, res, next) => {
  try {
    const { rpID } = getPasskeyConfig();
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: "required",
    });
    await saveChallenge(options.challenge, null, "authentication");
    res.json({ options });
  } catch (err) { next(err); }
});

// POST /auth/passkeys/verify-authentication
router.post("/passkeys/verify-authentication", async (req, res, next) => {
  try {
    const { challenge, credential } = z.object({
      challenge: z.string().min(1),
      credential: z.record(z.unknown()),
    }).parse(req.body);
    if (!await consumeChallenge(challenge, null, "authentication"))
      return res.status(400).json({ error: "Passkey sign-in expired. Please try again." });

    const credentialId = credential.id;
    if (typeof credentialId !== "string")
      return res.status(401).json({ error: "Passkey sign-in failed." });
    const { rows } = await query(
      `SELECT c.credential_id,c.public_key,c.counter,c.transports,u.id
       FROM passkey_credentials c JOIN users u ON u.id=c.user_id
       WHERE c.credential_id=$1`,
      [credentialId]
    );
    const stored = rows[0];
    if (!stored) return res.status(401).json({ error: "Passkey sign-in failed." });

    const { origins, rpID } = getPasskeyConfig();
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: challenge,
        expectedOrigin: origins,
        expectedRPID: rpID,
        credential: {
          id: stored.credential_id,
          publicKey: new Uint8Array(Buffer.from(stored.public_key, "base64url")),
          counter: Number(stored.counter),
          transports: stored.transports,
        },
        requireUserVerification: true,
      });
    } catch (err) {
      logger.warn({ msg: "Passkey authentication verification failed", error: err.message });
      return res.status(401).json({ error: "Passkey sign-in failed." });
    }
    if (!verification.verified)
      return res.status(401).json({ error: "Passkey sign-in failed." });

    await query(
      "UPDATE passkey_credentials SET counter=$1,last_used_at=NOW() WHERE credential_id=$2",
      [verification.authenticationInfo.newCounter, stored.credential_id]
    );
    res.json(await createSession(stored.id));
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// DELETE /auth/passkeys/:credentialId — a passkey can only be removed by its owner.
router.delete("/passkeys/:credentialId", requireAuth, async (req, res, next) => {
  try {
    const { credentialId } = z.object({ credentialId: z.string().min(1).max(1024) }).parse(req.params);
    const { current_password } = z.object({ current_password: z.string().min(1) }).parse(req.body);
    const { rows: userRows } = await query("SELECT password_hash FROM users WHERE id=$1", [req.user.id]);
    if (!userRows.length || !(await bcrypt.compare(current_password, userRows[0].password_hash)))
      return res.status(401).json({ error: "Incorrect password" });
    const { rowCount } = await query(
      "DELETE FROM passkey_credentials WHERE credential_id=$1 AND user_id=$2",
      [credentialId, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: "Passkey not found." });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// POST /auth/refresh
router.post("/refresh", async (req, res, next) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return res.status(400).json({ error: "refreshToken required" });
    const payload = jwt.verify(refreshToken, process.env.JWT_SECRET);
    const { rows } = await query(
      "SELECT id FROM refresh_tokens WHERE token_hash=$1 AND expires_at > NOW()",
      [hashTok(refreshToken)]
    );
    if (!rows.length) return res.status(401).json({ error: "Invalid or expired refresh token" });
    res.json({ accessToken: signAccess(payload.sub) });
  } catch (err) { next(err); }
});

// POST /auth/logout
router.post("/logout", requireAuth, async (req, res, next) => {
  try {
    const { refreshToken } = req.body;
    if (refreshToken) await query("DELETE FROM refresh_tokens WHERE token_hash=$1", [hashTok(refreshToken)]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /auth/me
router.get("/me", requireAuth, (req, res) => res.json({ user: req.user }));

// PATCH /auth/profile — update display name and/or budgeting style
router.patch("/profile", requireAuth, async (req, res, next) => {
  try {
    const d = z.object({
      full_name:   z.string().min(1).max(100).optional(),
      budget_mode: z.enum(["manual","percentage"]).optional(),
    }).refine(v => v.full_name!=null || v.budget_mode!=null, {message:"No valid fields"}).parse(req.body);
    const sets = [];
    const vals = [];
    if (d.full_name != null)   { vals.push(d.full_name);   sets.push(`full_name=$${vals.length}`); }
    if (d.budget_mode != null) { vals.push(d.budget_mode); sets.push(`budget_mode=$${vals.length}`); }
    vals.push(req.user.id);
    const { rows } = await query(
      `UPDATE users SET ${sets.join(",")} WHERE id=$${vals.length} RETURNING id,email,full_name,plan,role,budget_mode,household_id,(pin_hash IS NOT NULL) AS has_pin`,
      vals
    );
    res.json({ user: rows[0] });
  } catch(err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// POST /auth/set-pin — set, change, or remove (pin:null) the app lock PIN.
// Requires the account password, since this creates a new security boundary
// rather than just editing a display preference.
router.patch("/pin", requireAuth, async (req, res, next) => {
  try {
    const d = z.object({
      pin:              z.string().regex(/^\d{4,6}$/, "PIN must be 4-6 digits").nullable(),
      current_password: z.string().min(1),
    }).parse(req.body);
    const { rows } = await query("SELECT password_hash FROM users WHERE id=$1", [req.user.id]);
    if (!rows.length || !(await bcrypt.compare(d.current_password, rows[0].password_hash)))
      return res.status(401).json({ error: "Incorrect password" });
    const pinHash = d.pin ? await bcrypt.hash(d.pin, 12) : null;
    await query("UPDATE users SET pin_hash=$1 WHERE id=$2", [pinHash, req.user.id]);
    res.json({ ok: true, has_pin: !!pinHash });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// POST /auth/verify-pin — checks a submitted PIN against the stored hash.
// Purely a local-unlock confirmation; does not issue a new token.
router.post("/verify-pin", requireAuth, async (req, res, next) => {
  try {
    const { pin } = z.object({ pin: z.string().min(1) }).parse(req.body);
    const { rows } = await query("SELECT pin_hash FROM users WHERE id=$1", [req.user.id]);
    if (!rows.length || !rows[0].pin_hash) return res.status(400).json({ error: "No PIN set" });
    const ok = await bcrypt.compare(pin, rows[0].pin_hash);
    if (!ok) return res.status(401).json({ error: "Incorrect PIN" });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

// POST /auth/reset-data — factory reset: wipe all financial data, keep account
router.post("/reset-data", requireAuth, async (req, res) => {
  // A non-owner household member resetting would either be a confusing
  // no-op (if scoped to their own empty id) or wipe their partner's whole
  // financial life without asking (if scoped to the shared data) — block
  // it outright and point them at the actual owner.
  if (req.user.household_id) {
    const { rows: hh } = await query("SELECT owner_user_id FROM households WHERE id=$1", [req.user.household_id]);
    if (hh.length && hh[0].owner_user_id !== req.user.id) {
      return res.status(403).json({ error: "Only the household owner can reset shared data. Ask them, or leave the household first." });
    }
  }
  const uid = req.dataOwnerId;
  try {
    await withTransaction(async (client) => {
      await client.query("DELETE FROM loan_repayments        WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM loan_given_repayments  WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM investment_returns     WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM transactions           WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM recurring_transactions WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM goals                  WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM investments            WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM loans                  WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM loans_given            WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM wallets                WHERE user_id=$1", [uid]);
      await client.query("DELETE FROM categories             WHERE user_id=$1", [uid]);
      await seed(client, uid);
    });
    res.json({ ok: true });
  } catch(err) {
    logger.error({ msg: "Factory reset failed", uid, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// DELETE /auth/account — deactivate (soft delete) the user account
router.delete("/account", requireAuth, async (req, res, next) => {
  try {
    if (req.user.household_id) {
      const { rows: hh } = await query("SELECT owner_user_id FROM households WHERE id=$1", [req.user.household_id]);
      if (hh.length && hh[0].owner_user_id === req.user.id) {
        const { rows: members } = await query("SELECT id FROM users WHERE household_id=$1", [req.user.household_id]);
        if (members.length > 1) {
          return res.status(409).json({ error: "Dissolve your household first (or ask your partner to leave) before deactivating your account." });
        }
      } else {
        // Non-owner: clear the link first so the owner's member list stays accurate.
        await query("UPDATE users SET household_id=NULL WHERE id=$1", [req.user.id]);
      }
    }
    await query("UPDATE users SET is_active=FALSE WHERE id=$1", [req.user.id]);
    await query("DELETE FROM refresh_tokens WHERE user_id=$1", [req.user.id]);
    res.json({ ok: true });
  } catch(err) { next(err); }
});

// POST /auth/forgot-password
router.post("/forgot-password", async (req, res, next) => {
  try {
    if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
      return res.status(503).json({ error: "Email service is not configured yet. Please contact support." });
    }
    const { email } = z.object({ email: z.string().email().max(254) }).parse(req.body);
    const emailLower = email.toLowerCase();

    // Always respond 200 to prevent email enumeration
    const { rows } = await query("SELECT id FROM users WHERE email=$1", [emailLower]);
    if (!rows.length) return res.json({ ok: true });

    const userId = rows[0].id;

    // Per-email rate limit: max 3 reset requests per hour
    const { rows: recentResets } = await query(
      `SELECT COUNT(*) FROM password_reset_tokens
       WHERE user_id=$1 AND created_at > NOW() - INTERVAL '1 hour'`,
      [userId]
    );
    if (parseInt(recentResets[0].count) >= 3) {
      // Still return 200 to prevent enumeration
      return res.json({ ok: true });
    }

    // Clean up expired tokens to keep the table tidy
    await query("DELETE FROM password_reset_tokens WHERE expires_at < NOW()", []);

    // Invalidate any existing unused tokens for this user
    await query("DELETE FROM password_reset_tokens WHERE user_id=$1 AND used_at IS NULL", [userId]);

    const token     = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashTok(token);
    await query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '1 hour')`,
      [userId, tokenHash]
    );

    const frontendUrl = process.env.FRONTEND_URL || "https://pesayangu.africa";
    const resetUrl    = `${frontendUrl}?reset=${token}`;
    try {
      await sendResetEmail(emailLower, resetUrl);
    } catch (mailErr) {
      logger.error({ msg: "Failed to send reset email", error: mailErr.message });
      return res.status(503).json({ error: "Could not send reset email. Check your SMTP settings." });
    }

    logger.info({ msg: "Password reset requested", userId });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    if (err.code === "42P01") return res.status(503).json({ error: "Database not ready. Please try again in a moment." });
    logger.error({ msg: "forgot-password error", detail: err.message, code: err.code });
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// POST /auth/reset-password
router.post("/reset-password", async (req, res, next) => {
  try {
    const { token, password } = z.object({
      token:    z.string().min(1),
      password: z.string().min(8, "Password must be at least 8 characters"),
    }).parse(req.body);

    const { rows } = await query(
      `SELECT id, user_id FROM password_reset_tokens
       WHERE token_hash=$1 AND expires_at > NOW() AND used_at IS NULL`,
      [hashTok(token)]
    );
    if (!rows.length)
      return res.status(400).json({ error: "This reset link is invalid or has expired." });

    const password_hash = await bcrypt.hash(password, 12);
    await withTransaction(async (client) => {
      await client.query("UPDATE users SET password_hash=$1 WHERE id=$2", [password_hash, rows[0].user_id]);
      await client.query("UPDATE password_reset_tokens SET used_at=NOW() WHERE id=$1", [rows[0].id]);
      await client.query("DELETE FROM refresh_tokens WHERE user_id=$1", [rows[0].user_id]);
    });

    logger.info({ msg: "Password reset completed", userId: rows[0].user_id });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
    next(err);
  }
});

module.exports = router;
