// server.js
import 'dotenv/config.js';
import rateLimit from 'express-rate-limit';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';
import sharp from 'sharp';
import NodeCache from "node-cache";
import multer from 'multer';
import Razorpay from "razorpay";
import crypto from "crypto";
import path from 'path';
import axios from "axios";
import fs from 'fs';
import { fileURLToPath } from 'url';
import Tesseract from "tesseract.js"; // OCR library
import ffmpeg from "fluent-ffmpeg"; // for video duration
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import pg from "pg";
import PDFDocument from "pdfkit";
import { PDFParse } from "pdf-parse";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "canvas";
import cron from "node-cron";
const { Pool } = pg;
import jwt from "jsonwebtoken";
const pool = new Pool({
  connectionString: process.env.SUPABASE_DB_URL,
  ssl: {
    rejectUnauthorized: false,
  },
});
// ======================================================
// RESULT PDF UPLOAD
// ======================================================
const uploadResultPdf = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024,
    files: 1,
  },
});

const uploadPdf = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "application/pdf") {
      cb(null, true);
    } else {
      cb(new Error("Only PDF files are allowed"));
    }
  },
});
// ======================================================
// NORMALIZE EMAIL / PHONE
// ======================================================

function normalizeEmail(email) {
  return String(email || "")
    .trim()
    .toLowerCase();
}

function normalizePhone(phone) {
  return String(phone || "")
    .trim()
    .replace(/[\s()-]/g, "");
}

// ======================================================
// ======================================================
// PARSE ALL EXAM RESULTS
//
// Extracts rows such as:
//
// TEST-00249 TEST CANDIDATE 00249 100 51 51.00 40 PASSED
//
// Columns:
//
// Roll Number
// Candidate Name
// Total Marks
// Marks Obtained
// Percentage
// Passing Marks
// Result
// ======================================================

function parseAllExamResults(text) {
  const source =
    String(text || "")
      .replace(/\u00A0/g, " ")
      .replace(/\r/g, " ")
      .replace(/\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  if (!source) {
    return [];
  }

  // --------------------------------------------------
  // Find every roll-number section.
  //
  // Example:
  // TEST-00249
  // ...
  // TEST-00250
  // --------------------------------------------------

  const rollRegex =
    /\bTEST-\d+\b/gi;

  const matches = [
    ...source.matchAll(rollRegex),
  ];

  const results = [];

  for (
    let i = 0;
    i < matches.length;
    i++
  ) {
    const current =
      matches[i];

    const rollNumber =
      current[0]
        .trim()
        .toUpperCase();

    const start =
      current.index +
      current[0].length;

    const end =
      i + 1 < matches.length
        ? matches[i + 1].index
        : Math.min(
            source.length,
            start + 300
          );

    const rowText =
      source
        .slice(start, end)
        .trim();

    // ------------------------------------------------
    // Find result
    // ------------------------------------------------

    const resultMatch =
      rowText.match(
        /\b(PASSED|PASS|FAILED|FAIL)\b/i
      );

    if (!resultMatch) {
      continue;
    }

    // ------------------------------------------------
    // Text before PASS/FAIL
    // ------------------------------------------------

    const beforeResult =
      rowText
        .slice(
          0,
          resultMatch.index
        )
        .trim();

    // ------------------------------------------------
    // Numeric values
    //
    // Candidate name may contain numbers.
    //
    // Therefore the LAST FOUR numeric values are:
    //
    // total marks
    // marks obtained
    // percentage
    // passing marks
    // ------------------------------------------------

    const numbers =
      beforeResult.match(
        /\d+(?:\.\d+)?/g
      ) || [];

    if (numbers.length < 4) {
      continue;
    }

    const lastFour =
      numbers.slice(-4);

    const totalMarks =
      Number(lastFour[0]);

    const marksObtained =
      Number(lastFour[1]);

    const percentage =
      Number(lastFour[2]);

    const passingMarks =
      Number(lastFour[3]);

    if (
      !Number.isFinite(totalMarks) ||
      !Number.isFinite(marksObtained) ||
      !Number.isFinite(percentage) ||
      !Number.isFinite(passingMarks)
    ) {
      continue;
    }

    const result =
      /PASSED|PASS/i.test(
        resultMatch[1]
      )
        ? "passed"
        : "failed";

    results.push({
      roll_number:
        rollNumber,

      marks_obtained:
        marksObtained,

      total_marks:
        totalMarks,

      passing_marks:
        passingMarks,

      percentage:
        percentage,

      result:
        result,
    });
  }

  // --------------------------------------------------
  // Remove duplicate roll numbers
  // --------------------------------------------------

  const uniqueResults =
    new Map();

  for (const item of results) {
    uniqueResults.set(
      item.roll_number,
      item
    );
  }

  return [
    ...uniqueResults.values(),
  ];
}

// ======================================================
// EXTRACT TEXT FROM PDF
// ======================================================

async function extractResultPdfText(pdfBuffer) {
  const parser = new PDFParse({
    data: pdfBuffer,
  });

  try {
    const result = await parser.getText();

    return result.text || "";
  } finally {
    await parser.destroy();
  }
}
async function logAdminAction(actor, action, metadata = {}) {
  try {

    return {
      success: true
    };
  } catch (err) {
    return {
      success: false,
      error: err.message
    };
  }
}
ffmpeg.setFfmpegPath(ffmpegInstaller.path);
// In-memory cache for video durations (key: file path, value: duration in seconds)
const videoDurationCache = new NodeCache({ stdTTL: 60 * 60 }); // 1 hour TTL

// Temporary folder for resumable uploads
const TMP_UPLOAD_DIR = path.resolve("tmp/uploads");
// Ensure folder exists
fs.mkdirSync(TMP_UPLOAD_DIR, { recursive: true });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();

app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Admin-Key"],
}));
// ======================================================
// BODY PARSERS
// ======================================================

// Razorpay webhook MUST use raw body
app.use(
  "/razorpay/webhook",
  express.raw({ type: "application/json" })
);

// Normal JSON requests
app.use(express.json());

// URL-encoded requests
app.use(express.urlencoded({ extended: true }));
const globalFormData = multer({
  storage: multer.memoryStorage(),

  limits: {
    fields: 100,
    fieldSize: 10 * 1024 * 1024,
  },
});

app.use(
  (req, res, next) => {
    const contentType =
      req.headers["content-type"] || "";

    // Only process multipart/form-data
    if (
      !contentType.startsWith(
        "multipart/form-data"
      )
    ) {
      return next();
    }

    // --------------------------------------------------
    // FILE UPLOAD ROUTES
    // These routes have their own Multer middleware.
    // --------------------------------------------------

    const fileUploadRoutes = [
      "/users/profile-image",
      "/admin/exams/",
    ];

    const isFileUploadRoute =
      fileUploadRoutes.some((route) =>
        req.path.startsWith(route)
      );

    if (isFileUploadRoute) {
      return next();
    }

    // --------------------------------------------------
    // TEXT-ONLY FORM DATA
    // --------------------------------------------------

    return globalFormData.none()(
      req,
      res,
      next
    );
  }
);
// Rate limiter for auth & KYC endpoints
const limiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 5,
  message: { success: false, error: 'Too many requests, try again later.' },
});
app.use(['/login'], limiter);
// 1️⃣ Allowed MIME types (must be **global**)
const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg'];
// Trust proxy for correct client IP
app.set('trust proxy', 1)

/* =======================
   SUPABASE SETUP
======================= */
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY || !process.env.SUPABASE_ANON_KEY) {
  console.error("❌ Missing Supabase env variables");
  process.exit(1);
}
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY  // service role key
);
function getUserClient(token) {
  return createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY,
    {
      global: {
        headers: {
          Authorization: token, // ✅ no req here
        },
      },
    }
  );
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const supabaseAnon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
/**
 * Delete file safely (local or Supabase)
 * @param {string} filePath - path or URL of file
 * @param {object} options - { useSupabase: boolean, bucket: string }
 */
export async function deleteFile(filePath, options = { useSupabase: false, bucket: "" }) {
  if (!filePath) return;

  if (options.useSupabase) {
    const { error } = await supabase.storage.from(options.bucket).remove([filePath]);
    if (error) console.error("Supabase delete error:", error);
  } else {
    fs.unlink(filePath, (err) => {
      if (err) console.error("Failed to delete file:", filePath, err);
    });
  }
}
/**
 * Update a file column in a table and delete old file if exists
 */
export async function updateFile({ db, table, recordId, newFilePath, fileColumn, storageOptions = { useSupabase: false, bucket: "" } }) {
  const res = await db.query(`SELECT ${fileColumn} FROM ${table} WHERE id=$1`, [recordId]);
  const oldFile = res.rows[0]?.[fileColumn];

  // Update the table
  await db.query(`UPDATE ${table} SET ${fileColumn}=$1 WHERE id=$2`, [newFilePath, recordId]);

  // Delete old file if exists and different
  if (oldFile && oldFile !== newFilePath) {
    await deleteFile(oldFile, storageOptions);
  }
}
// Helper function to validate UUID (v4)
function isUUID(uuid) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid);
}
export function extractFilePath(publicUrl, bucket) {
  if (!publicUrl) return null;
  const parts = publicUrl.split(`/${bucket}/`);
  return parts[1] || null;
}
/* =======================
   RAZORPAY SETUP
======================= */
let razorpay = null;
if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
  razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
  });
  console.log("✅ Razorpay enabled");
} else console.log("⚠️ Razorpay disabled (no keys)");
// Define role hierarchy
const ROLE_HIERARCHY = {
  admin: 4,
  subadmin: 3,
  manager: 2,
  support: 1,
  user: 0
};

// =======================
// AUTH MIDDLEWARE
// =======================
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, error: "Unauthorized: missing token" });
    }

    const token = authHeader.replace("Bearer ", "").trim();

    const { data, error } = await supabaseAnon.auth.getUser(token);
    if (error || !data?.user) {
      return res.status(401).json({ success: false, error: "Unauthorized: invalid token" });
    }

    req.user = data.user;

    // Fetch roles once and attach
    const roles = await getUserRoles(req.user.id);
    req.user.roles = roles;
    req.user.highest_role = getHighestRole(roles);

    next();
  } catch (err) {
    console.error("[Auth] Exception:", err.message);
    return res.status(500).json({ success: false, error: "Auth failed" });
  }
}

// =======================
// ADMIN / HIERARCHY MIDDLEWARE
// =======================
function requireAdminHierarchy(allowedRoles = []) {
  return async (req, res, next) => {
    try {
      // requireAuth must run first
      if (!req.user) {
        return res.status(401).json({ success: false, error: "Unauthorized: no user info" });
      }

      const { roles, highest_role } = req.user;

      if (!roles || roles.length === 0) {
        return res.status(403).json({ success: false, error: "Not admin staff" });
      }

      if (!allowedRoles.includes(highest_role)) {
        return res.status(403).json({ success: false, error: "Insufficient role" });
      }

      // Extra check for "admin" role
      if (highest_role === "admin") {
        const adminKey = req.headers["x-admin-key"];
        if (!adminKey || adminKey !== process.env.ADMIN_KEY) {
          return res.status(403).json({ success: false, error: "Admin key required" });
        }
      }

      next();
    } catch (err) {
      console.error("[Admin] Exception:", err.message);
      return res.status(500).json({ success: false, error: "Admin middleware failed" });
    }
  };
}



// Helper: check if manager can manage target role
function canManageRole(managerRole, targetRole) {
  return ROLE_HIERARCHY[managerRole] > ROLE_HIERARCHY[targetRole];
}
// =======================
// Fetch roles safely, bypassing RLS
// =======================
async function getUserRoles(userId) {
  const { data, error } = await supabase
    .rpc("get_user_roles_safe", { p_user_id: userId });

  if (error) throw error;

  return (data || []).map(r => r.role); // no ": any"
}


// =======================
// Helper: get highest role
// =======================
function getHighestRole(roles = []) {
  const hierarchy = ["support", "manager", "subadmin", "admin"];
  let highest = null;
  for (const r of roles) {
    if (!highest || hierarchy.indexOf(r) > hierarchy.indexOf(highest)) {
      highest = r;
    }
  }
  return highest;
}

async function ensureUserExists(user_id) {
  if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

  const { data, error } = await supabase.from('users').select('id').eq('id', user_id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("User does not exist");
}
async function updatePassword(newPassword) {
  const { data, error } = await supabase.auth.updateUser({
    password: newPassword
  });

  if (error) {
    console.error("Error updating password:", error.message);
    return { success: false, error: error.message };
  }
  
  return { success: true, data };
}

// ======================================================
// MIDDLEWARE: Require Terms Accepted
// ======================================================
async function requireTermsAccepted(req, res, next) {
  try {
    const userId = req.user.id;

    // Fetch latest active T&C
    const { data: activeTerms, error: termsError } = await supabase
      .from("terms_conditions")
      .select("id, version, content")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .single();

    if (termsError || !activeTerms) {
      console.error("Error fetching active T&C:", termsError);
      return res.status(500).json({ success: false, error: "Terms not configured" });
    }

    // Check if user already accepted
    const { data: acceptance } = await supabase
      .from("user_terms_acceptance")
      .select("id")
      .eq("user_id", userId)
      .eq("terms_id", activeTerms.id)
      .maybeSingle();

    const accepted = !!acceptance;

    if (!accepted) {
      // Return 403 with T&C content for frontend to display
      return res.status(403).json({
        success: false,
        error: "Terms & Conditions not accepted",
        terms_required: true,
        terms_version: activeTerms.version,
        terms_content: activeTerms.content
      });
    }

    // User has accepted, continue to route
    next();
  } catch (err) {
    console.error("T&C validation error:", err.message);
    return res.status(500).json({ success: false, error: "Terms validation failed" });
  }
}
// Multer setup for memory storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 }, // max 200MB per chunk
});


// Multer setup for profile image (max 500 KB)
const uploadProfile = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 200 * 1024, // 200 KB
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      "image/jpeg",
      "image/png",
      "image/jpg",
    ];

    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only JPEG/PNG images are allowed"));
    }
  },
});
// POST /api/verify-admin-key
app.post("/api/verify-admin-key", async (req, res) => {
  try {
    const { key } = req.body;
    if (!key) return res.status(400).json({ success: false, error: "Missing key" });

    const valid = key === process.env.ADMIN_KEY;
    res.json({ success: valid });

  } catch (err) {
    console.error("Admin key verification error:", err.message);
    res.status(500).json({ success: false, error: "Server error" });
  }
});

/* =======================
   CREATE USER (Supabase Auth + Users)
======================= */
app.post("/users", async (req, res) => {
  try {
    const { email, name, password } = req.body;

    if (!email) {
      return res.status(400).json({ success: false, error: "Missing email" });
    }

    // 1️⃣ Create user in Supabase Auth only
    const { data: createData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password: password || Math.random().toString(36).slice(-12),
      email_confirm: true,
      user_metadata: { name } // trigger will insert into users table
    });

    if (authErr) {
      if (authErr.message?.toLowerCase().includes("already")) {
        return res.status(400).json({ success: false, error: "Email already exists" });
      }
      throw authErr;
    }

    // 2️⃣ Optional: log admin action
    await logAdminAction(email, "create_user", { name });

    // 3️⃣ Respond without exposing user_id
    res.json({ success: true, message: "Account created" });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
// ======================================================
// LOGIN
// Email OR Phone Number + Password
// ======================================================

app.post("/login", async (req, res) => {
  try {
    let { email, phone_number, password } = req.body;

    // --------------------------------------------------
    // NORMALIZE INPUT
    // --------------------------------------------------

    email = email?.trim().toLowerCase() || null;
    phone_number = phone_number?.trim() || null;
    password = password?.trim() || null;

    // --------------------------------------------------
    // PASSWORD REQUIRED
    // --------------------------------------------------

    if (!password) {
      return res.status(400).json({
        success: false,
        error: "Password is required",
      });
    }

    // --------------------------------------------------
    // EMAIL OR PHONE REQUIRED
    // --------------------------------------------------

    if (!email && !phone_number) {
      return res.status(400).json({
        success: false,
        error: "Email or phone number is required",
      });
    }

    // --------------------------------------------------
    // BOTH EMAIL + PHONE PROVIDED
    // BOTH MUST BELONG TO SAME USER
    // --------------------------------------------------

    if (email && phone_number) {
      const {
        data: user,
        error: userError,
      } = await supabaseAdmin
        .from("users")
        .select("id, email, phone_number")
        .eq("email", email)
        .eq("phone_number", phone_number)
        .maybeSingle();

      if (userError) {
        return res.status(500).json({
          success: false,
          error: "Unable to process login",
        });
      }

      if (!user) {
        return res.status(401).json({
          success: false,
          error: "Invalid email/phone or password",
        });
      }
    }

    // --------------------------------------------------
    // PHONE LOGIN
    // Find email associated with phone number
    // --------------------------------------------------

    if (!email && phone_number) {
      const {
        data: user,
        error: userError,
      } = await supabaseAdmin
        .from("users")
        .select("id, email, phone_number")
        .eq("phone_number", phone_number)
        .maybeSingle();

      if (userError) {
        return res.status(500).json({
          success: false,
          error: "Unable to process login",
        });
      }

      if (!user || !user.email) {
        return res.status(401).json({
          success: false,
          error: "Invalid phone number or password",
        });
      }

      email = user.email;
    }

    // --------------------------------------------------
    // EMAIL LOGIN
    // --------------------------------------------------

    const {
      data,
      error,
    } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      return res.status(401).json({
        success: false,
        error: "Invalid email/phone or password",
      });
    }

    if (!data.user || !data.session) {
      return res.status(401).json({
        success: false,
        error: "Login failed",
      });
    }

    // --------------------------------------------------
    // EMAIL VERIFICATION
    // --------------------------------------------------

    if (!data.user.email_confirmed_at) {
      return res.status(401).json({
        success: false,
        error: "Verify email first",
      });
    }

    // --------------------------------------------------
    // FETCH USER PROFILE
    // --------------------------------------------------

    const {
      data: profile,
      error: profileError,
    } = await supabaseAdmin
      .from("users")
      .select(`
        id,
        name,
        phone_number,
        profile_image_url
      `)
      .eq("id", data.user.id)
      .maybeSingle();

    // Don't expose database error to client
    if (profileError) {
      return res.status(500).json({
        success: false,
        error: "Unable to load user profile",
      });
    }

    // --------------------------------------------------
    // FETCH ACTIVE TERMS
    // --------------------------------------------------

    const {
      data: activeTerms,
      error: termsError,
    } = await supabaseAdmin
      .from("terms_conditions")
      .select("id, version, content")
      .eq("is_active", true)
      .order("created_at", {
        ascending: false,
      })
      .limit(1)
      .maybeSingle();

    if (termsError) {
      return res.status(500).json({
        success: false,
        error: "Unable to load terms",
      });
    }

    // --------------------------------------------------
    // CHECK TERMS ACCEPTANCE
    // --------------------------------------------------

    let termsRequired = false;
    let termsVersion = null;
    let termsContent = null;

    if (activeTerms) {
      const {
        data: acceptance,
        error: acceptanceError,
      } = await supabaseAdmin
        .from("user_terms_acceptance")
        .select("id")
        .eq("user_id", data.user.id)
        .eq("terms_id", activeTerms.id)
        .maybeSingle();

      if (acceptanceError) {
        return res.status(500).json({
          success: false,
          error: "Unable to check terms acceptance",
        });
      }

      if (!acceptance) {
        termsRequired = true;
        termsVersion = activeTerms.version;
        termsContent = activeTerms.content;
      }
    }

    // --------------------------------------------------
    // RESPONSE
    // --------------------------------------------------

    return res.json({
      success: true,
      message: "Login successful",

      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,

      user: {
        id: profile?.id || data.user.id,
        email: data.user.email,
        name: profile?.name || "",
        phone_number: profile?.phone_number || null,
        profile_image_url:
          profile?.profile_image_url || null,
      },

      terms_required: termsRequired,
      terms_version: termsVersion,
      terms_content: termsContent,
    });

  } catch (err) {
    return res.status(401).json({
      success: false,
      error: "Invalid email/phone or password",
    });
  }
});
// GET /terms/latest (auth required)
app.get("/terms/latest", requireAuth, async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ success: false, error: "Unauthorized" });

  try {
    // 1️⃣ Fetch latest active terms
    const { data: terms, error } = await supabase
      .from("terms_conditions")
      .select("id, version, content")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!terms || error) {
      return res.json({ success: true, terms: null, message: "No active terms" });
    }

    // 2️⃣ Check if user already accepted terms
    const { data: accepted } = await supabase
      .from("user_terms_acceptance")
      .select("id")
      .eq("user_id", userId)
      .eq("terms_id", terms.id)
      .maybeSingle();

    // 3️⃣ Respond WITHOUT sending the internal id
    res.json({
      success: true,
      terms: {
        version: terms.version,
        content: terms.content
      },
      accepted: !!accepted,
      terms_required: !accepted
    });

  } catch (err) {
    console.error("Terms fetch error:", err.stack || err);
    res.status(500).json({ success: false, error: "Server error" });
  }
});

// POST /terms/accept
app.post("/terms/accept", requireAuth, async (req, res) => {
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  try {
    // 1️⃣ Get latest active terms (only version, no id returned to user)
    const { data: latestTerms } = await supabase
      .from("terms_conditions")
      .select("id, version") // id is only for DB usage, not sent in response
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    // 2️⃣ If no active terms, respond
    if (!latestTerms) {
      return res.json({
        success: true,
        message: "No terms to accept",
        terms_required: false,
        user: { email: "", name: "", is_premium: false }
      });
    }

    // 3️⃣ Upsert acceptance safely (internal use only)
    await supabaseAdmin
      .from("user_terms_acceptance")
      .upsert({ user_id: userId, terms_id: latestTerms.id }, { onConflict: "user_id,terms_id" });

    // 4️⃣ Fetch user profile safely
    const { data: profile } = await supabase
      .from("users")
      .select("name, email, phone_number")
      .eq("id", userId)
      .maybeSingle();

    // 5️⃣ Respond without exposing terms id
    res.json({
      success: true,
      message: "Terms accepted",
      user: {
        email: profile?.email || "",
        name: profile?.name || "",
      },
      terms_required: false
    });

  } catch (err) {
    console.error("Accept terms error:", err.stack || err);
    res.status(500).json({ success: false, error: "Server error" });
  }
});

// ======================================================
// FORGOT PASSWORD
// Email OR Phone Number
// ======================================================

app.post("/forgot-password", async (req, res) => {
  try {
    let { email, phone_number } = req.body;

    // --------------------------------------------------
    // NORMALIZE INPUT
    // --------------------------------------------------

    email = email?.trim().toLowerCase() || null;
    phone_number = phone_number?.trim() || null;

    // --------------------------------------------------
    // AT LEAST ONE REQUIRED
    // --------------------------------------------------

    if (!email && !phone_number) {
      return res.status(400).json({
        success: false,
        error: "Email or phone number is required",
      });
    }

    let query = supabaseAdmin
      .from("users")
      .select("id, email, phone_number");

    // --------------------------------------------------
    // BOTH EMAIL + PHONE PROVIDED
    // BOTH MUST BELONG TO SAME USER
    // --------------------------------------------------

    if (email && phone_number) {
      query = query
        .eq("email", email)
        .eq("phone_number", phone_number);
    }

    // --------------------------------------------------
    // ONLY EMAIL
    // --------------------------------------------------

    else if (email) {
      query = query.eq("email", email);
    }

    // --------------------------------------------------
    // ONLY PHONE
    // --------------------------------------------------

    else if (phone_number) {
      query = query.eq("phone_number", phone_number);
    }

    const {
      data: user,
      error: userError,
    } = await query.maybeSingle();

    if (userError) {
      console.error("❌ Forgot password user lookup:", userError);

      return res.status(500).json({
        success: false,
        error: "Unable to process request",
      });
    }

    // --------------------------------------------------
    // USER NOT FOUND
    // --------------------------------------------------

    if (!user) {
      return res.status(404).json({
        success: false,
        error: "Account not found",
      });
    }

    // --------------------------------------------------
    // ACCOUNT MUST HAVE EMAIL
    // --------------------------------------------------

    if (!user.email) {
      return res.status(400).json({
        success: false,
        error: "No email is registered with this account",
      });
    }

    // --------------------------------------------------
    // SEND SUPABASE PASSWORD RESET EMAIL
    // --------------------------------------------------

    const { error: resetError } =
      await supabase.auth.resetPasswordForEmail(
        user.email,
        {
          redirectTo:
            `${process.env.FRONTEND_URL}/reset-password`,
        }
      );

    if (resetError) {
      console.error(
        "❌ Supabase reset email error:",
        resetError
      );

      return res.status(500).json({
        success: false,
        error: "Unable to send password reset email",
      });
    }

    return res.json({
      success: true,
      message:
        "Password reset email sent successfully",
    });

  } catch (err) {
    console.error(
      "❌ /forgot-password error:",
      err
    );

    return res.status(500).json({
      success: false,
      error: "Something went wrong",
    });
  }
});

/* ======================= RESET PASSWORD ======================= */
// ======================================================
// RESET PASSWORD
// ======================================================

app.post("/reset-password", async (req, res) => {
  try {
    const { access_token, new_password } = req.body;

    // --------------------------------------------------
    // VALIDATION
    // --------------------------------------------------

    if (!access_token || !new_password) {
      return res.status(400).json({
        success: false,
        error: "access_token and new_password are required",
      });
    }

    // --------------------------------------------------
    // PASSWORD VALIDATION
    // --------------------------------------------------

    if (new_password.length < 8) {
      return res.status(400).json({
        success: false,
        error: "Password must be at least 8 characters",
      });
    }

    // --------------------------------------------------
    // CHECK TOKEN EXPIRATION
    // --------------------------------------------------

    let decodedToken;

    try {
      decodedToken = jwt.decode(access_token);
    } catch (err) {
      return res.status(401).json({
        success: false,
        error: "Invalid reset token",
      });
    }

    if (!decodedToken) {
      return res.status(401).json({
        success: false,
        error: "Invalid reset token",
      });
    }

    // JWT exp is Unix timestamp in seconds
    if (
      decodedToken.exp &&
      decodedToken.exp <= Math.floor(Date.now() / 1000)
    ) {
      return res.status(401).json({
        success: false,
        error: "Password reset link has expired",
      });
    }

    // --------------------------------------------------
    // CREATE SUPABASE CLIENT USING RESET TOKEN
    // --------------------------------------------------

    const client = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY,
      {
        global: {
          headers: {
            Authorization: `Bearer ${access_token}`,
          },
        },
      }
    );

    // --------------------------------------------------
    // VERIFY TOKEN / GET USER
    // --------------------------------------------------

    const {
      data: {
        user,
      },
      error: userError,
    } = await client.auth.getUser();

    if (userError || !user) {
      console.error(
        "❌ Reset token verification:",
        userError
      );

      return res.status(401).json({
        success: false,
        error: "Invalid or expired reset link",
      });
    }

    // --------------------------------------------------
    // UPDATE PASSWORD
    // --------------------------------------------------

    const { error: updateError } =
      await client.auth.updateUser({
        password: new_password,
      });

    if (updateError) {
      console.error(
        "❌ Password update error:",
        updateError
      );

      return res.status(400).json({
        success: false,
        error: updateError.message,
      });
    }

    // --------------------------------------------------
    // SUCCESS
    // --------------------------------------------------

    return res.json({
      success: true,
      message: "Password reset successful",
    });

  } catch (err) {
    console.error(
      "❌ /reset-password error:",
      err
    );

    return res.status(500).json({
      success: false,
      error: "Something went wrong",
    });
  }
});

// ======================================================
// UPLOAD / UPDATE PROFILE IMAGE
// multipart/form-data
// Field name: image
// ======================================================
app.post(
  "/users/profile-image",
  requireAuth,
  uploadProfile.single("image"),
  async (req, res) => {
    try {
      const userId = req.user.id;
      const bucket = "profile";

      // --------------------------------------------------
      // CHECK FILE
      // --------------------------------------------------

      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: "No file uploaded",
        });
      }

      // --------------------------------------------------
      // RESIZE + COMPRESS
      // --------------------------------------------------

      const resizedImage = await sharp(req.file.buffer)
        .resize(512, 512, {
          fit: "cover",
        })
        .jpeg({
          quality: 80,
        })
        .toBuffer();

      // --------------------------------------------------
      // CHECK FINAL SIZE
      // --------------------------------------------------

      const imageSizeKb = Number(
        (resizedImage.length / 1024).toFixed(2)
      );

      if (resizedImage.length > 200 * 1024) {
        return res.status(400).json({
          success: false,
          error: `Image exceeds 200 KB. Compressed size is ${imageSizeKb} KB.`,
        });
      }

      // --------------------------------------------------
      // NEW FILE NAME
      // --------------------------------------------------

      const timestamp = Date.now();

      const fileName =
        `${userId}/profile-${timestamp}.jpg`;

      // --------------------------------------------------
      // LIST OLD PROFILE IMAGES
      // --------------------------------------------------

      const {
        data: existingFiles,
        error: listError,
      } = await supabaseAdmin.storage
        .from(bucket)
        .list(`${userId}/`);

      if (listError) {
        console.warn(
          "Failed to list old avatars:",
          listError.message
        );
      }

      // --------------------------------------------------
      // DELETE OLD PROFILE IMAGES
      // --------------------------------------------------

      if (
        existingFiles &&
        existingFiles.length > 0
      ) {
        const oldFilePaths = existingFiles.map(
          (file) => `${userId}/${file.name}`
        );

        const {
          error: removeError,
        } = await supabaseAdmin.storage
          .from(bucket)
          .remove(oldFilePaths);

        if (removeError) {
          console.warn(
            "Failed to delete old avatars:",
            removeError.message
          );
        }
      }

      // --------------------------------------------------
      // UPLOAD NEW IMAGE
      // --------------------------------------------------

      const {
        error: uploadError,
      } = await supabaseAdmin.storage
        .from(bucket)
        .upload(
          fileName,
          resizedImage,
          {
            contentType: "image/jpeg",
            upsert: true,
          }
        );

      if (uploadError) {
        throw uploadError;
      }

      // --------------------------------------------------
      // UPDATE USERS TABLE
      // --------------------------------------------------

      const {
        error: updateError,
      } = await supabaseAdmin
        .from("users")
        .update({
          profile_image_url: fileName,
        })
        .eq("id", userId);

      if (updateError) {
        // Remove uploaded file if DB update fails
        await supabaseAdmin.storage
          .from(bucket)
          .remove([fileName]);

        throw updateError;
      }

      // --------------------------------------------------
      // SUCCESS
      // --------------------------------------------------

      return res.json({
        success: true,
        profile_image_path: fileName,
        image_size_kb: imageSizeKb,
        image_size_bytes: resizedImage.length,
        message: "Profile image updated",
      });

    } catch (err) {
      console.error(
        "Profile image upload error:",
        err
      );

      return res.status(500).json({
        success: false,
        error:
          err.message ||
          "Internal server error",
      });
    }
  }
);

// ======================================================
// GET USER PROFILE
// GET /users/profile
// ======================================================

app.get(
  "/users/profile",
  requireAuth,
  async (req, res) => {

    try {

      const userId =
        req.user?.id;

      if (!userId) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      const BUCKET = "profile";

      // --------------------------------------------------
      // FETCH USER PROFILE
      // --------------------------------------------------

      const {
        data: profile,
        error: profileError,
      } =
        await supabaseAdmin
          .from("users")
          .select(`
            id,
            name,
            email,
            phone_number,
            profile_image_url
          `)
          .eq("id", userId)
          .single();

      if (profileError) {
        throw profileError;
      }

      // --------------------------------------------------
      // GENERATE SIGNED IMAGE URL
      // --------------------------------------------------

      let profileImageUrl = null;

      if (profile.profile_image_url) {

        const {
          data: signedData,
          error: signedError,
        } =
          await supabaseAdmin.storage
            .from(BUCKET)
            .createSignedUrl(
              profile.profile_image_url,
              60 * 60
            );

        if (
          !signedError &&
          signedData
        ) {

          profileImageUrl =
            signedData.signedUrl;

        } else {

          console.warn(
            "Failed to generate signed URL:",
            signedError?.message
          );
        }
      }

      // --------------------------------------------------
      // RESPONSE
      // --------------------------------------------------

      return res.json({

        success: true,

        user: {

          id:
            profile.id,

          email:
            profile.email,

          phone_number:
            profile.phone_number,

          name:
            profile.name,

          profile_image_url:
            profileImageUrl,
        },
      });

    } catch (err) {

      console.error(
        "GET /users/profile error:",
        err
      );

      return res.status(500).json({

        success: false,

        error:
          err.message ||
          "Internal server error",
      });
    }
  }
);


// ======================================================
// UPDATE USER INFORMATION
// ======================================================

app.post(
  "/user/update-info",
  requireAuth,
  async (req, res) => {

    try {

      const {
        name,
        email,
        phone_number,
        current_password,
        new_password,
      } = req.body;

      const userId = req.user.id;
      const currentEmail = req.user.email;


      // -----------------------------------------------
      // Current password required
      // -----------------------------------------------

      if (!current_password) {
        return res.status(400).json({
          success: false,
          error:
            "Current password is required for any update",
        });
      }


      // -----------------------------------------------
      // Verify current password
      // -----------------------------------------------

      const {
        data: signInData,
        error: signErr,
      } =
        await supabaseAnon.auth.signInWithPassword({
          email: currentEmail,
          password: current_password,
        });


      if (
        signErr ||
        !signInData?.user
      ) {
        return res.status(400).json({
          success: false,
          error: "Current password is incorrect",
        });
      }


      // -----------------------------------------------
      // Normalize values
      // -----------------------------------------------

      const normalizedEmail =
        email
          ? normalizeEmail(email)
          : null;

      const normalizedPhone =
        phone_number
          ? normalizePhone(phone_number)
          : null;


      // -----------------------------------------------
      // Prevent empty update
      // -----------------------------------------------

      if (
        !name &&
        !normalizedEmail &&
        !normalizedPhone &&
        !new_password
      ) {
        return res.status(400).json({
          success: false,
          error: "No changes provided",
        });
      }


      // -----------------------------------------------
      // PHONE UNIQUENESS CHECK
      // -----------------------------------------------

      if (normalizedPhone) {

        const {
          data: existingPhone,
          error: phoneError,
        } =
          await supabaseAdmin
            .from("users")
            .select("id")
            .eq(
              "phone_number",
              normalizedPhone
            )
            .neq("id", userId)
            .maybeSingle();


        if (phoneError) {
          throw phoneError;
        }


        if (existingPhone) {
          return res.status(409).json({
            success: false,
            error:
              "This phone number is already registered",
          });
        }
      }


      // -----------------------------------------------
      // EMAIL UNIQUENESS CHECK
      // -----------------------------------------------

      if (normalizedEmail) {

        const {
          data: existingEmail,
          error: emailError,
        } =
          await supabaseAdmin
            .from("users")
            .select("id")
            .eq("email", normalizedEmail)
            .neq("id", userId)
            .maybeSingle();


        if (emailError) {
          throw emailError;
        }


        if (existingEmail) {
          return res.status(409).json({
            success: false,
            error:
              "This email is already registered",
          });
        }
      }


      // -----------------------------------------------
      // AUTH UPDATE
      // -----------------------------------------------

      const authUpdates = {};

      if (new_password) {
        authUpdates.password =
          new_password;
      }

      if (normalizedEmail) {
        authUpdates.email =
          normalizedEmail;
      }

      if (name) {
        authUpdates.user_metadata = {
          name: name.trim(),
        };
      }


      // -----------------------------------------------
      // UPDATE SUPABASE AUTH
      // -----------------------------------------------

      if (
        Object.keys(authUpdates).length > 0
      ) {

        const {
          error: authError,
        } =
          await supabaseAdmin.auth.admin
            .updateUserById(
              userId,
              authUpdates
            );

        if (authError) {
          throw authError;
        }
      }


      // -----------------------------------------------
      // DATABASE UPDATE
      // -----------------------------------------------

      const dbUpdates = {};

      if (name) {
        dbUpdates.name =
          name.trim();
      }

      if (normalizedEmail) {
        dbUpdates.email =
          normalizedEmail;
      }

      if (normalizedPhone) {
        dbUpdates.phone_number =
          normalizedPhone;
      }


      if (
        Object.keys(dbUpdates).length > 0
      ) {

        const {
          error: dbError,
        } =
          await supabaseAdmin
            .from("users")
            .update(dbUpdates)
            .eq("id", userId);

        if (dbError) {

          // PostgreSQL unique violation
          if (dbError.code === "23505") {
            return res.status(409).json({
              success: false,
              error:
                "Email or phone number is already registered",
            });
          }

          throw dbError;
        }
      }


      // -----------------------------------------------
      // AUDIT LOG
      // -----------------------------------------------

      /*
       * Only execute this if your database has
       * user_audit table.
       *
       * If you don't have the table yet, remove
       * this section.
       */

      try {

        await supabaseAdmin
          .from("user_audit")
          .insert({
            user_id: userId,
            action: "update_profile",
            meta: {
              name_updated: !!name,
              email_updated: !!normalizedEmail,
              phone_updated: !!normalizedPhone,
              password_changed: !!new_password,
            },
          });

      } catch (auditError) {

        console.error(
          "Audit log error:",
          auditError.message
        );
      }


      // -----------------------------------------------
      // SUCCESS
      // -----------------------------------------------

      return res.json({
        success: true,
        message:
          "User information updated successfully",
        updated: {
          name: !!name,
          email: !!normalizedEmail,
          phone_number: !!normalizedPhone,
          password: !!new_password,
        },
      });

    } catch (err) {

      console.error(
        "❌ /user/update-info error:",
        err
      );

      return res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);
// ======================================================
// CANDIDATE PROFILE
// ======================================================

// ======================================================
// CREATE CANDIDATE PROFILE
// ======================================================
// ======================================================
// CANDIDATE PROFILE
// ======================================================

// ======================================================
// CREATE CANDIDATE PROFILE
// POST /api/candidate/profile
// ======================================================

app.post(
  "/api/candidate/profile",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;

      const {
        full_name,
        date_of_birth,
        gender,

        phone_number,
        alternative_phone_number,

        email,
        alternative_email,

        address,
        city,
        state,
        pincode,

        aadhaar_last_four,

        highest_qualification,
        qualification_name,
        specialization,
        university_or_board,
        passing_year,
        percentage,

        has_experience,
        experience_type,
        total_experience_months,

        company_name,
        job_title,
        experience_start_date,
        experience_end_date,
        experience_description,

        self_experience_title,
        self_experience_description,
        self_experience_start_date,
        self_experience_end_date,
        self_experience_proof_available,

        preferred_job_role,

        information_declaration_accepted,
      } = req.body;

      // ==================================================
      // NORMALIZE BASIC VALUES
      // ==================================================

      const fullName =
        String(full_name || "").trim();

      const phone =
        String(phone_number || "").trim();

      const alternativePhone =
        String(
          alternative_phone_number || ""
        ).trim();

      const primaryEmail =
        String(email || "")
          .trim()
          .toLowerCase();

      const alternativeEmail =
        String(
          alternative_email || ""
        )
          .trim()
          .toLowerCase();

      const aadhaarLastFour =
        String(
          aadhaar_last_four || ""
        ).trim();

      const highestQualification =
        String(
          highest_qualification || ""
        ).trim();

      const cityValue =
        String(city || "").trim();

      const stateValue =
        String(state || "").trim();

      const pincodeValue =
        String(pincode || "").trim();

      const preferredRole =
        String(
          preferred_job_role || ""
        ).trim();

      // ==================================================
      // REQUIRED FIELDS
      // Match frontend requirements
      // ==================================================

      if (!fullName) {
        return res.status(400).json({
          success: false,
          message: "Full name is required",
        });
      }

      if (!date_of_birth) {
        return res.status(400).json({
          success: false,
          message: "Date of birth is required",
        });
      }

      if (!gender) {
        return res.status(400).json({
          success: false,
          message: "Gender is required",
        });
      }

      if (
        !/^\d{10}$/.test(phone)
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Phone number must contain exactly 10 digits",
        });
      }

      if (
        !/^\d{10}$/.test(
          alternativePhone
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Alternative phone number must contain exactly 10 digits",
        });
      }

      if (!primaryEmail) {
        return res.status(400).json({
          success: false,
          message: "Email is required",
        });
      }

      if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
          primaryEmail
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid email address",
        });
      }

      if (!alternativeEmail) {
        return res.status(400).json({
          success: false,
          message:
            "Alternative email is required",
        });
      }

      if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
          alternativeEmail
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid alternative email address",
        });
      }

      if (
        primaryEmail ===
        alternativeEmail
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Alternative email must be different from primary email",
        });
      }

      if (!address?.trim()) {
        return res.status(400).json({
          success: false,
          message: "Address is required",
        });
      }

      if (!cityValue) {
        return res.status(400).json({
          success: false,
          message:
            "City / District is required",
        });
      }

      if (!stateValue) {
        return res.status(400).json({
          success: false,
          message: "State is required",
        });
      }

      if (
        !/^\d{6}$/.test(
          pincodeValue
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "PIN Code must contain exactly 6 digits",
        });
      }

      if (
        !/^\d{4}$/.test(
          aadhaarLastFour
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Aadhaar last four digits must contain exactly 4 digits",
        });
      }

      if (
        !highestQualification
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Highest qualification is required",
        });
      }

      if (
        !qualification_name?.trim()
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Qualification name is required",
        });
      }

      if (
        !specialization?.trim()
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Specialization is required",
        });
      }

      if (
        !university_or_board?.trim()
      ) {
        return res.status(400).json({
          success: false,
          message:
            "University / Board is required",
        });
      }

      // ==================================================
      // PASSING YEAR
      // ==================================================

      if (
        passing_year ===
          undefined ||
        passing_year === null ||
        passing_year === ""
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Passing year is required",
        });
      }

      const passingYearNumber =
        Number(passing_year);

      const currentYear =
        new Date().getFullYear();

      if (
        !Number.isInteger(
          passingYearNumber
        ) ||
        passingYearNumber < 1950 ||
        passingYearNumber >
          currentYear
      ) {
        return res.status(400).json({
          success: false,
          message:
            `Passing year must be between 1950 and ${currentYear}`,
        });
      }

      // ==================================================
      // PERCENTAGE
      // ==================================================

      if (
        percentage ===
          undefined ||
        percentage === null ||
        percentage === ""
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Percentage / CGPA is required",
        });
      }

      const percentageNumber =
        Number(percentage);

      if (
        !Number.isFinite(
          percentageNumber
        ) ||
        percentageNumber < 0 ||
        percentageNumber > 100
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Percentage / CGPA must be between 0 and 100",
        });
      }

      // ==================================================
      // EXPERIENCE NORMALIZATION
      //
      // none
      // formal
      // self_experience
      // both
      // ==================================================

      const allowedExperienceTypes = [
        "none",
        "formal",
        "self_experience",
        "both",
      ];

      let finalExperienceType =
        String(
          experience_type || ""
        ).trim();

      if (
        !allowedExperienceTypes.includes(
          finalExperienceType
        )
      ) {
        finalExperienceType =
          has_experience === true ||
          has_experience === "true"
            ? "formal"
            : "none";
      }

      const experienced =
        finalExperienceType !==
        "none";

      // ==================================================
      // FORMAL EXPERIENCE VALIDATION
      // ==================================================

      const showsFormalExperience =
        finalExperienceType ===
          "formal" ||
        finalExperienceType ===
          "both";

      if (showsFormalExperience) {
        if (
          !company_name?.trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Company name is required for formal experience",
          });
        }

        if (
          !job_title?.trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Job title is required for formal experience",
          });
        }

        if (
          total_experience_months ===
            undefined ||
          total_experience_months ===
            null ||
          total_experience_months ===
            ""
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Total experience is required",
          });
        }

        const months =
          Number(
            total_experience_months
          );

        if (
          !Number.isInteger(
            months
          ) ||
          months < 1
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Total experience must be a valid number of months",
          });
        }

        if (
          !experience_start_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Employment start date is required",
          });
        }

        if (
          !experience_end_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Employment end date is required",
          });
        }

        if (
          experience_end_date <
          experience_start_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Employment end date cannot be before start date",
          });
        }

        if (
          !experience_description?.trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Employment description is required",
          });
        }
      }

      // ==================================================
      // SELF EXPERIENCE VALIDATION
      // ==================================================

      const showsSelfExperience =
        finalExperienceType ===
          "self_experience" ||
        finalExperienceType ===
          "both";

      if (showsSelfExperience) {
        if (
          !self_experience_title?.trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience / project title is required",
          });
        }

        if (
          !self_experience_description?.trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience description is required",
          });
        }

        if (
          !self_experience_start_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience start date is required",
          });
        }

        if (
          !self_experience_end_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience end date is required",
          });
        }

        if (
          self_experience_end_date <
          self_experience_start_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience end date cannot be before start date",
          });
        }

        const proofSelected =
          self_experience_proof_available ===
            true ||
          self_experience_proof_available ===
            false ||
          self_experience_proof_available ===
            "true" ||
          self_experience_proof_available ===
            "false";

        if (!proofSelected) {
          return res.status(400).json({
            success: false,
            message:
              "Please select whether self experience proof is available",
          });
        }
      }

      // ==================================================
      // DECLARATION
      // ==================================================

      const declarationAccepted =
        information_declaration_accepted ===
          true ||
        information_declaration_accepted ===
          "true";

      if (
        !declarationAccepted
      ) {
        return res.status(400).json({
          success: false,
          message:
            "You must accept the declaration",
        });
      }

      // ==================================================
      // CHECK EXISTING PROFILE
      // ==================================================

      const {
        data: existingProfile,
        error: existingError,
      } = await supabaseAdmin
        .from(
          "candidate_profiles"
        )
        .select("id")
        .eq(
          "user_id",
          userId
        )
        .maybeSingle();

      if (existingError) {
        console.error(
          "Existing candidate profile check error:",
          existingError
        );

        return res.status(500).json({
          success: false,
          message:
            "Failed to check candidate profile",
        });
      }

      if (existingProfile) {
        return res.status(409).json({
          success: false,
          message:
            "Candidate profile already exists",
        });
      }

      // ==================================================
      // CREATE
      //
      // Admin/system fields:
      // aadhaar_verified = false
      // education_verified = false
      // status = pending
      // ==================================================

      const { data, error } =
        await supabaseAdmin
          .from(
            "candidate_profiles"
          )
          .insert({
            user_id: userId,

            full_name:
              fullName,

            date_of_birth:
              date_of_birth,

            gender:
              gender,

            phone_number:
              phone,

            alternative_phone_number:
              alternativePhone,

            email:
              primaryEmail,

            alternative_email:
              alternativeEmail,

            address:
              address.trim(),

            city:
              cityValue,

            state:
              stateValue,

            pincode:
              pincodeValue,

            aadhaar_verified:
              false,

            aadhaar_last_four:
              aadhaarLastFour,

            education_verified:
              false,

            highest_qualification:
              highestQualification,

            qualification_name:
              qualification_name.trim(),

            specialization:
              specialization.trim(),

            university_or_board:
              university_or_board.trim(),

            passing_year:
              passingYearNumber,

            percentage:
              percentageNumber,

            has_experience:
              experienced,

            experience_type:
              finalExperienceType,

            total_experience_months:
              showsFormalExperience
                ? Number(
                    total_experience_months
                  )
                : 0,

            company_name:
              showsFormalExperience
                ? company_name.trim()
                : null,

            job_title:
              showsFormalExperience
                ? job_title.trim()
                : null,

            experience_start_date:
              showsFormalExperience
                ? experience_start_date
                : null,

            experience_end_date:
              showsFormalExperience
                ? experience_end_date
                : null,

            experience_description:
              showsFormalExperience
                ? experience_description.trim()
                : null,

            self_experience_title:
              showsSelfExperience
                ? self_experience_title.trim()
                : null,

            self_experience_description:
              showsSelfExperience
                ? self_experience_description.trim()
                : null,

            self_experience_start_date:
              showsSelfExperience
                ? self_experience_start_date
                : null,

            self_experience_end_date:
              showsSelfExperience
                ? self_experience_end_date
                : null,

            self_experience_proof_available:
              showsSelfExperience
                ? (
                    self_experience_proof_available ===
                      true ||
                    self_experience_proof_available ===
                      "true"
                  )
                : false,

            preferred_job_role:
              preferredRole,

            information_declaration_accepted:
              true,

            declaration_accepted_at:
              new Date().toISOString(),

            status:
              "pending",
          })
          .select("*")
          .single();

      if (error) {
        console.error(
          "Create candidate profile error:",
          error
        );

        if (
          error.code ===
          "23505"
        ) {
          return res.status(409).json({
            success: false,
            message:
              "Candidate profile already exists",
          });
        }

        return res.status(500).json({
          success: false,
          message:
            error.message,
        });
      }

      return res.status(201).json({
        success: true,

        message:
          "Candidate profile created successfully",

        profile:
          data,
      });

    } catch (error) {
      console.error(
        "❌ Candidate profile POST error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          error?.message ||
          "Internal server error",
      });
    }
  }
);

// ======================================================
// GET OWN CANDIDATE PROFILE
// GET /api/candidate/profile
// ======================================================

app.get(
  "/api/candidate/profile",
  requireAuth,
  async (req, res) => {
    try {
      const userId =
        req.user.id;

      const {
        data,
        error,
      } = await supabaseAdmin
        .from(
          "candidate_profiles"
        )
        .select("*")
        .eq(
          "user_id",
          userId
        )
        .maybeSingle();

      if (error) {
        console.error(
          "Get candidate profile error:",
          error
        );

        return res.status(500).json({
          success: false,
          message:
            error.message,
        });
      }

      if (!data) {
        return res.status(404).json({
          success: false,
          message:
            "Candidate profile not found",
        });
      }

      return res.status(200).json({
        success: true,
        profile: data,
      });

    } catch (error) {
      console.error(
        "Candidate profile GET error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Internal server error",
      });
    }
  }
);
app.get("/api/candidate/verified-status", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;

    const { data, error } = await supabaseAdmin
      .from("candidate_profiles")
      .select(`
        status,
        aadhaar_verified,
        education_verified
      `)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      console.error("Candidate verification status error:", error);

      return res.status(500).json({
        success: false,
        error: "Unable to fetch verification status"
      });
    }

    // Candidate has not created their profile yet
    if (!data) {
      return res.json({
        success: true,
        profile_exists: false,
        status: "not_submitted",
        aadhaar_verified: false,
        education_verified: false
      });
    }

    return res.json({
      success: true,
      profile_exists: true,
      status: data.status || "pending",
      aadhaar_verified: !!data.aadhaar_verified,
      education_verified: !!data.education_verified
    });

  } catch (err) {
    console.error("GET /api/candidate/verified-status:", err);

    return res.status(500).json({
      success: false,
      error: "Server error"
    });
  }
});
// ======================================================
// UPDATE OWN CANDIDATE PROFILE
// PUT /api/candidate/profile
// ======================================================

app.put(
  "/api/candidate/profile",
  requireAuth,
  async (req, res) => {
    try {
      const userId =
        req.user.id;

      // ==================================================
      // ONLY USER-EDITABLE FIELDS
      //
      // DO NOT allow:
      // aadhaar_verified
      // education_verified
      // status
      // user_id
      // id
      // created_at
      // updated_at
      // declaration timestamp
      // ==================================================

      const allowedFields = [
        "full_name",
        "date_of_birth",
        "gender",

        "phone_number",
        "alternative_phone_number",

        "email",
        "alternative_email",

        "address",
        "city",
        "state",
        "pincode",

        "aadhaar_last_four",

        "highest_qualification",
        "qualification_name",
        "specialization",
        "university_or_board",
        "passing_year",
        "percentage",

        "has_experience",
        "experience_type",
        "total_experience_months",

        "company_name",
        "job_title",
        "experience_start_date",
        "experience_end_date",
        "experience_description",

        "self_experience_title",
        "self_experience_description",
        "self_experience_start_date",
        "self_experience_end_date",
        "self_experience_proof_available",

        "preferred_job_role",

        "information_declaration_accepted",
      ];

      const incoming = {};

      for (
        const field of allowedFields
      ) {
        if (
          req.body[field] !==
          undefined
        ) {
          incoming[field] =
            req.body[field];
        }
      }

      if (
        Object.keys(incoming)
          .length === 0
      ) {
        return res.status(400).json({
          success: false,
          message:
            "No fields provided for update",
        });
      }

      // ==================================================
      // FETCH EXISTING PROFILE
      // ==================================================

      const {
        data: existingProfile,
        error: profileError,
      } = await supabaseAdmin
        .from(
          "candidate_profiles"
        )
        .select("*")
        .eq(
          "user_id",
          userId
        )
        .maybeSingle();

      if (profileError) {
        console.error(
          "Fetch candidate before update error:",
          profileError
        );

        return res.status(500).json({
          success: false,
          message:
            profileError.message,
        });
      }

      if (!existingProfile) {
        return res.status(404).json({
          success: false,
          message:
            "Candidate profile not found",
        });
      }

      // ==================================================
      // MERGE OLD + NEW VALUES
      // This lets PUT validate the complete final profile.
      // ==================================================

      const merged = {
        ...existingProfile,
        ...incoming,
      };

      // ==================================================
      // BASIC VALIDATION
      // ==================================================

      const fullName =
        String(
          merged.full_name ||
            ""
        ).trim();

      const phone =
        String(
          merged.phone_number ||
            ""
        ).trim();

      const alternativePhone =
        String(
          merged
            .alternative_phone_number ||
            ""
        ).trim();

      const primaryEmail =
        String(
          merged.email ||
            ""
        )
          .trim()
          .toLowerCase();

      const alternativeEmail =
        String(
          merged
            .alternative_email ||
            ""
        )
          .trim()
          .toLowerCase();

      const aadhaarLastFour =
        String(
          merged.aadhaar_last_four ||
            ""
        ).trim();

      const city =
        String(
          merged.city ||
            ""
        ).trim();

      const state =
        String(
          merged.state ||
            ""
        ).trim();

      const pincode =
        String(
          merged.pincode ||
            ""
        ).trim();

      const highestQualification =
        String(
          merged
            .highest_qualification ||
            ""
        ).trim();

      const qualificationName =
        String(
          merged
            .qualification_name ||
            ""
        ).trim();

      const specialization =
        String(
          merged.specialization ||
            ""
        ).trim();

      const university =
        String(
          merged
            .university_or_board ||
            ""
        ).trim();

      const preferredRole =
        String(
          merged.preferred_job_role ||
            ""
        ).trim();

      if (!fullName) {
        return res.status(400).json({
          success: false,
          message:
            "Full name is required",
        });
      }

      if (
        !merged.date_of_birth
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Date of birth is required",
        });
      }

      if (!merged.gender) {
        return res.status(400).json({
          success: false,
          message:
            "Gender is required",
        });
      }

      if (
        !/^\d{10}$/.test(
          phone
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Phone number must contain exactly 10 digits",
        });
      }

      if (
        !/^\d{10}$/.test(
          alternativePhone
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Alternative phone number must contain exactly 10 digits",
        });
      }

      if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
          primaryEmail
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid email address",
        });
      }

      if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
          alternativeEmail
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid alternative email address",
        });
      }

      if (
        primaryEmail ===
        alternativeEmail
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Alternative email must be different from primary email",
        });
      }

      if (
        !String(
          merged.address || ""
        ).trim()
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Address is required",
        });
      }

      if (!city) {
        return res.status(400).json({
          success: false,
          message:
            "City / District is required",
        });
      }

      if (!state) {
        return res.status(400).json({
          success: false,
          message:
            "State is required",
        });
      }

      if (
        !/^\d{6}$/.test(
          pincode
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "PIN Code must contain exactly 6 digits",
        });
      }

      if (
        !/^\d{4}$/.test(
          aadhaarLastFour
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Aadhaar last four digits must contain exactly 4 digits",
        });
      }

      if (!highestQualification) {
        return res.status(400).json({
          success: false,
          message:
            "Highest qualification is required",
        });
      }

      if (!qualificationName) {
        return res.status(400).json({
          success: false,
          message:
            "Qualification name is required",
        });
      }

      if (!specialization) {
        return res.status(400).json({
          success: false,
          message:
            "Specialization is required",
        });
      }

      if (!university) {
        return res.status(400).json({
          success: false,
          message:
            "University / Board is required",
        });
      }

      // ==================================================
      // EDUCATION NUMBERS
      // ==================================================

      const passingYear =
        Number(
          merged.passing_year
        );

      const percentage =
        Number(
          merged.percentage
        );

      const currentYear =
        new Date().getFullYear();

      if (
        !Number.isInteger(
          passingYear
        ) ||
        passingYear < 1950 ||
        passingYear >
          currentYear
      ) {
        return res.status(400).json({
          success: false,
          message:
            `Passing year must be between 1950 and ${currentYear}`,
        });
      }

      if (
        !Number.isFinite(
          percentage
        ) ||
        percentage < 0 ||
        percentage > 100
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Percentage / CGPA must be between 0 and 100",
        });
      }

      // ==================================================
      // EXPERIENCE
      // ==================================================

      const allowedExperienceTypes = [
        "none",
        "formal",
        "self_experience",
        "both",
      ];

      let finalExperienceType =
        String(
          merged.experience_type ||
            ""
        ).trim();

      if (
        !allowedExperienceTypes.includes(
          finalExperienceType
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid experience type",
        });
      }

      const experienced =
        finalExperienceType !==
        "none";

      const showsFormalExperience =
        finalExperienceType ===
          "formal" ||
        finalExperienceType ===
          "both";

      const showsSelfExperience =
        finalExperienceType ===
          "self_experience" ||
        finalExperienceType ===
          "both";

      if (showsFormalExperience) {
        if (
          !String(
            merged.company_name ||
              ""
          ).trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Company name is required for formal experience",
          });
        }

        if (
          !String(
            merged.job_title ||
              ""
          ).trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Job title is required for formal experience",
          });
        }

        const months =
          Number(
            merged
              .total_experience_months
          );

        if (
          !Number.isInteger(
            months
          ) ||
          months < 1
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Total experience must be at least 1 month",
          });
        }

        if (
          !merged
            .experience_start_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Employment start date is required",
          });
        }

        if (
          !merged
            .experience_end_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Employment end date is required",
          });
        }

        if (
          merged
            .experience_end_date <
          merged
            .experience_start_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Employment end date cannot be before start date",
          });
        }

        if (
          !String(
            merged
              .experience_description ||
              ""
          ).trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Employment description is required",
          });
        }
      }

      if (showsSelfExperience) {
        if (
          !String(
            merged
              .self_experience_title ||
              ""
          ).trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience / project title is required",
          });
        }

        if (
          !String(
            merged
              .self_experience_description ||
              ""
          ).trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience description is required",
          });
        }

        if (
          !merged
            .self_experience_start_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience start date is required",
          });
        }

        if (
          !merged
            .self_experience_end_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience end date is required",
          });
        }

        if (
          merged
            .self_experience_end_date <
          merged
            .self_experience_start_date
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Self experience end date cannot be before start date",
          });
        }

        const proofSelected =
          merged
            .self_experience_proof_available ===
            true ||
          merged
            .self_experience_proof_available ===
            false ||
          merged
            .self_experience_proof_available ===
            "true" ||
          merged
            .self_experience_proof_available ===
            "false";

        if (!proofSelected) {
          return res.status(400).json({
            success: false,
            message:
              "Please select whether self experience proof is available",
          });
        }
      }

      // ==================================================
      // DECLARATION
      // ==================================================

      const declarationAccepted =
        merged
          .information_declaration_accepted ===
          true ||
        merged
          .information_declaration_accepted ===
          "true";

      if (
        !declarationAccepted
      ) {
        return res.status(400).json({
          success: false,
          message:
            "You must accept the declaration",
        });
      }

      // ==================================================
      // BUILD CLEAN UPDATE
      // ==================================================

      const updateData = {
        full_name:
          fullName,

        date_of_birth:
          merged.date_of_birth,

        gender:
          merged.gender,

        phone_number:
          phone,

        alternative_phone_number:
          alternativePhone,

        email:
          primaryEmail,

        alternative_email:
          alternativeEmail,

        address:
          String(
            merged.address
          ).trim(),

        city,

        state,

        pincode,

        aadhaar_last_four:
          aadhaarLastFour,

        highest_qualification:
          highestQualification,

        qualification_name:
          qualificationName,

        specialization,

        university_or_board:
          university,

        passing_year:
          passingYear,

        percentage:
          percentage,

        has_experience:
          experienced,

        experience_type:
          finalExperienceType,

        total_experience_months:
          showsFormalExperience
            ? Number(
                merged
                  .total_experience_months
              )
            : 0,

        company_name:
          showsFormalExperience
            ? String(
                merged.company_name
              ).trim()
            : null,

        job_title:
          showsFormalExperience
            ? String(
                merged.job_title
              ).trim()
            : null,

        experience_start_date:
          showsFormalExperience
            ? merged
                .experience_start_date
            : null,

        experience_end_date:
          showsFormalExperience
            ? merged
                .experience_end_date
            : null,

        experience_description:
          showsFormalExperience
            ? String(
                merged
                  .experience_description
              ).trim()
            : null,

        self_experience_title:
          showsSelfExperience
            ? String(
                merged
                  .self_experience_title
              ).trim()
            : null,

        self_experience_description:
          showsSelfExperience
            ? String(
                merged
                  .self_experience_description
              ).trim()
            : null,

        self_experience_start_date:
          showsSelfExperience
            ? merged
                .self_experience_start_date
            : null,

        self_experience_end_date:
          showsSelfExperience
            ? merged
                .self_experience_end_date
            : null,

        self_experience_proof_available:
          showsSelfExperience
            ? (
                merged
                  .self_experience_proof_available ===
                  true ||
                merged
                  .self_experience_proof_available ===
                  "true"
              )
            : false,

        preferred_job_role:
          preferredRole,

        information_declaration_accepted:
          true,

        // Server controls this.
        declaration_accepted_at:
          existingProfile
            .information_declaration_accepted
            ? existingProfile.declaration_accepted_at ||
              new Date().toISOString()
            : new Date().toISOString(),

        updated_at:
          new Date().toISOString(),
      };

      // ==================================================
      // UPDATE
      // ==================================================

      const {
        data,
        error,
      } = await supabaseAdmin
        .from(
          "candidate_profiles"
        )
        .update(updateData)
        .eq(
          "user_id",
          userId
        )
        .select("*")
        .single();

      if (error) {
        console.error(
          "Update candidate profile error:",
          error
        );

        if (
          error.code ===
          "23505"
        ) {
          return res.status(409).json({
            success: false,
            message:
              "Email or phone number is already registered",
          });
        }

        return res.status(500).json({
          success: false,
          message:
            error.message,
        });
      }
      
// ==================================================
// RESET already_give_exam
// ==================================================

const { error: userStatusError } =
  await supabaseAdmin
    .from("users")
    .update({
      already_give_exam: false,
    })
    .eq("id", userId);

if (userStatusError) {
  console.error(
    "Reset already_give_exam error:",
    userStatusError
  );

  return res.status(500).json({
    success: false,
    message:
      "Candidate profile updated, but exam status could not be updated",
  });
}

      return res.status(200).json({
        success: true,
        message:
          "Candidate profile updated successfully",
        profile:
          data,
      });

    } catch (error) {
      console.error(
        "❌ Candidate profile PUT error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          error?.message ||
          "Internal server error",
      });
    }
  }
);

// ======================================================
// ADMIN / SUBADMIN - GET ALL CANDIDATES
// GET /api/admin/candidates
//
// Returns complete candidate profile information.
//
// Accessible only to:
//   - admin
//   - subadmin
//
// Does NOT include:
//   - passwords
//   - access tokens
//   - refresh tokens
//   - Supabase Auth secrets
//
// Candidate table fields returned:
//   id
//   user_id
//   full_name
//   date_of_birth
//   gender
//   phone_number
//   alternative_phone_number
//   email
//   alternative_email
//   address
//   city
//   state
//   pincode
//   aadhaar_verified
//   aadhaar_last_four
//   education_verified
//   highest_qualification
//   qualification_name
//   specialization
//   university_or_board
//   passing_year
//   percentage
//   has_experience
//   experience_type
//   total_experience_months
//   company_name
//   job_title
//   experience_start_date
//   experience_end_date
//   experience_description
//   self_experience_title
//   self_experience_description
//   self_experience_start_date
//   self_experience_end_date
//   self_experience_proof_available
//   preferred_job_role
//   information_declaration_accepted
//   declaration_accepted_at
//   status
//   created_at
//   updated_at
// ======================================================

app.get(
  "/api/admin/candidates",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      // --------------------------------------------------
      // GET ALL CANDIDATES
      // --------------------------------------------------

      const {
        data,
        error,
      } = await supabaseAdmin
        .from("candidate_profiles")
        .select(`
          id,
          user_id,

          full_name,
          date_of_birth,
          gender,

          phone_number,
          alternative_phone_number,

          email,
          alternative_email,

          address,
          city,
          state,
          pincode,

          aadhaar_verified,
          aadhaar_last_four,

          education_verified,
          highest_qualification,
          qualification_name,
          specialization,
          university_or_board,
          passing_year,
          percentage,

          has_experience,
          experience_type,
          total_experience_months,

          company_name,
          job_title,
          experience_start_date,
          experience_end_date,
          experience_description,

          self_experience_title,
          self_experience_description,
          self_experience_start_date,
          self_experience_end_date,
          self_experience_proof_available,

          preferred_job_role,

          information_declaration_accepted,
          declaration_accepted_at,

          status,
          created_at,
          updated_at
        `)
        .order("created_at", {
          ascending: false,
        });

      // --------------------------------------------------
      // DATABASE ERROR
      // --------------------------------------------------

      if (error) {
        console.error(
          "❌ Get all candidates error:",
          error
        );

        return res.status(500).json({
          success: false,
          message:
            "Failed to load candidate information",
        });
      }

      // --------------------------------------------------
      // SUCCESS
      // --------------------------------------------------

      return res.status(200).json({
        success: true,
        count: data?.length || 0,
        candidates: data || [],
      });

    } catch (error) {
      console.error(
        "❌ Admin candidates endpoint error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          error?.message ||
          "Internal server error",
      });
    }
  }
);


// ======================================================
// ADMIN / SUBADMIN - VERIFY CANDIDATE
// PATCH /api/admin/candidates/:candidateId/verify
//
// Verifiable fields:
//   - aadhaar_verified
//   - education_verified
//
// experience_verified is NOT used.
// ======================================================

app.patch(
  "/api/admin/candidates/:candidateId/verify",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { candidateId } = req.params;

      // --------------------------------------------------
      // VALIDATE CANDIDATE ID
      // --------------------------------------------------

      if (!candidateId || !isUUID(candidateId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid candidate ID",
        });
      }

      const {
        aadhaar_verified,
        education_verified,
      } = req.body;

      const updates = {};

      // --------------------------------------------------
      // AADHAAR VERIFICATION
      // --------------------------------------------------

      if (aadhaar_verified !== undefined) {
        updates.aadhaar_verified =
          aadhaar_verified === true ||
          aadhaar_verified === "true";
      }

      // --------------------------------------------------
      // EDUCATION VERIFICATION
      // --------------------------------------------------

      if (education_verified !== undefined) {
        updates.education_verified =
          education_verified === true ||
          education_verified === "true";
      }

      // --------------------------------------------------
      // NOTHING TO UPDATE
      // --------------------------------------------------

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({
          success: false,
          message:
            "Provide aadhaar_verified or education_verified",
        });
      }

      // --------------------------------------------------
      // UPDATED TIMESTAMP
      // --------------------------------------------------

      updates.updated_at =
        new Date().toISOString();

      // --------------------------------------------------
      // UPDATE CANDIDATE
      // --------------------------------------------------

      const {
        data,
        error,
      } = await supabaseAdmin
        .from("candidate_profiles")
        .update(updates)
        .eq("id", candidateId)
        .select(`
          id,
          user_id,
          full_name,
          aadhaar_verified,
          education_verified,
          updated_at
        `)
        .single();

      // --------------------------------------------------
      // DATABASE ERROR
      // --------------------------------------------------

      if (error) {
        console.error(
          "❌ Admin candidate verification error:",
          error
        );

        return res.status(500).json({
          success: false,
          message:
            "Failed to update candidate verification",
        });
      }

      // --------------------------------------------------
      // SUCCESS
      // --------------------------------------------------

      return res.status(200).json({
        success: true,
        message:
          "Candidate verification updated successfully",
        candidate: data,
      });

    } catch (error) {
      console.error(
        "❌ Admin verify candidate endpoint error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          error?.message ||
          "Internal server error",
      });
    }
  }
);
// ======================================================
// RECRUITER PROFILE
// ======================================================

// ======================================================
// HELPER: GET RECRUITER PROFILE
// ======================================================

async function getRecruiterProfile(userId) {
  const {
    data: recruiter,
    error,
  } = await supabaseAdmin
    .from("recruiter_profiles")
    .select(`
      id,
      user_id,
      company_name,
      company_type,
      industry_type,
      company_website,
      company_email,
      company_phone,
      company_address,
      city,
      state,
      pincode,
      contact_person_name,
      contact_person_designation,
      contact_person_email,
      contact_person_phone,
      company_verified,
      verified_at,
      status,
      created_at,
      updated_at
    `)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return recruiter || null;
}


// ======================================================
// POST /api/recruiter/profile
// CREATE RECRUITER PROFILE
// ======================================================

app.post(
  "/api/recruiter/profile",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;

      const body = req.body || {};

      const {
        company_name,
        company_type,
        industry_type,
        company_website,
        company_email,
        company_phone,
        company_address,
        city,
        state,
        pincode,
        contact_person_name,
        contact_person_designation,
        contact_person_email,
        contact_person_phone,
      } = body;

      // --------------------------------------------------
      // REQUIRED
      // --------------------------------------------------

      if (
        typeof company_name !== "string" ||
        !company_name.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "Company name is required",
        });
      }

      if (
        typeof company_email !== "string" ||
        !company_email.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "Company email is required",
        });
      }

      if (
        typeof company_phone !== "string" ||
        !company_phone.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "Company phone is required",
        });
      }

      if (
        typeof company_address !== "string" ||
        !company_address.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "Company address is required",
        });
      }

      if (
        typeof city !== "string" ||
        !city.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "City / District is required",
        });
      }

      if (
        typeof state !== "string" ||
        !state.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "State is required",
        });
      }

      if (
        typeof pincode !== "string" ||
        !/^\d{6}$/.test(
          pincode.trim()
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "A valid 6-digit PIN code is required",
        });
      }

      if (
        typeof contact_person_name !== "string" ||
        !contact_person_name.trim()
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Contact person name is required",
        });
      }

      // --------------------------------------------------
      // CHECK EXISTING PROFILE
      // --------------------------------------------------

      const existing =
        await getRecruiterProfile(userId);

      if (existing) {
        return res.status(409).json({
          success: false,
          error:
            "Recruiter profile already exists",
          profile: existing,
        });
      }

      // --------------------------------------------------
      // CREATE
      // --------------------------------------------------

      const {
        data,
        error,
      } = await supabaseAdmin
        .from("recruiter_profiles")
        .insert({
          user_id: userId,

          company_name:
            company_name.trim(),

          company_type:
            typeof company_type === "string" &&
            company_type.trim()
              ? company_type.trim()
              : null,

          industry_type:
            typeof industry_type === "string" &&
            industry_type.trim()
              ? industry_type.trim()
              : null,

          company_website:
            typeof company_website === "string" &&
            company_website.trim()
              ? company_website.trim()
              : null,

          company_email:
            company_email
              .trim()
              .toLowerCase(),

          company_phone:
            company_phone.trim(),

          company_address:
            company_address.trim(),

          city:
            city.trim(),

          state:
            state.trim(),

          pincode:
            pincode.trim(),

          contact_person_name:
            contact_person_name.trim(),

          contact_person_designation:
            typeof contact_person_designation ===
              "string" &&
            contact_person_designation.trim()
              ? contact_person_designation.trim()
              : null,

          contact_person_email:
            typeof contact_person_email === "string" &&
            contact_person_email.trim()
              ? contact_person_email
                  .trim()
                  .toLowerCase()
              : null,

          contact_person_phone:
            typeof contact_person_phone === "string" &&
            contact_person_phone.trim()
              ? contact_person_phone.trim()
              : null,

          // IMPORTANT:
          // recruiter cannot verify itself
          company_verified: false,
          verified_at: null,
          status: "pending",
        })
        .select("*")
        .single();

      if (error) {
        console.error(
          "❌ POST recruiter profile:",
          error
        );

        return res.status(500).json({
          success: false,
          error: error.message,
        });
      }

      return res.status(201).json({
        success: true,
        message:
          "Company information submitted successfully and is awaiting verification",
        profile: data,
      });
    } catch (error) {
      console.error(
        "❌ POST /api/recruiter/profile:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to create recruiter profile",
      });
    }
  }
);


// ======================================================
// GET /api/recruiter/profile
// ======================================================

app.get(
  "/api/recruiter/profile",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;

      const recruiter =
        await getRecruiterProfile(userId);

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      return res.status(200).json({
        success: true,
        profile: recruiter,
      });
    } catch (error) {
      console.error(
        "❌ GET /api/recruiter/profile:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to load recruiter profile",
      });
    }
  }
);


// ======================================================
// PATCH /api/recruiter/profile
// ======================================================

app.patch(
  "/api/recruiter/profile",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;

      const body = req.body || {};

      const {
        company_name,
        company_type,
        industry_type,
        company_website,
        company_email,
        company_phone,
        company_address,
        city,
        state,
        pincode,
        contact_person_name,
        contact_person_designation,
        contact_person_email,
        contact_person_phone,
      } = body;

      // --------------------------------------------------
      // REQUIRED
      // --------------------------------------------------

      if (
        typeof company_name !== "string" ||
        !company_name.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "Company name is required",
        });
      }

      if (
        typeof company_email !== "string" ||
        !company_email.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "Company email is required",
        });
      }

      if (
        typeof company_phone !== "string" ||
        !company_phone.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "Company phone is required",
        });
      }

      if (
        typeof company_address !== "string" ||
        !company_address.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "Company address is required",
        });
      }

      if (
        typeof city !== "string" ||
        !city.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "City / District is required",
        });
      }

      if (
        typeof state !== "string" ||
        !state.trim()
      ) {
        return res.status(400).json({
          success: false,
          error: "State is required",
        });
      }

      if (
        typeof pincode !== "string" ||
        !/^\d{6}$/.test(
          pincode.trim()
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "A valid 6-digit PIN code is required",
        });
      }

      if (
        typeof contact_person_name !== "string" ||
        !contact_person_name.trim()
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Contact person name is required",
        });
      }

      // --------------------------------------------------
      // PROFILE MUST EXIST
      // --------------------------------------------------

      const recruiter =
        await getRecruiterProfile(userId);

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      // --------------------------------------------------
      // UPDATE
      // --------------------------------------------------

      const {
        data,
        error,
      } = await supabaseAdmin
        .from("recruiter_profiles")
        .update({
          company_name:
            company_name.trim(),

          company_type:
            typeof company_type === "string" &&
            company_type.trim()
              ? company_type.trim()
              : null,

          industry_type:
            typeof industry_type === "string" &&
            industry_type.trim()
              ? industry_type.trim()
              : null,

          company_website:
            typeof company_website === "string" &&
            company_website.trim()
              ? company_website.trim()
              : null,

          company_email:
            company_email
              .trim()
              .toLowerCase(),

          company_phone:
            company_phone.trim(),

          company_address:
            company_address.trim(),

          city:
            city.trim(),

          state:
            state.trim(),

          pincode:
            pincode.trim(),

          contact_person_name:
            contact_person_name.trim(),

          contact_person_designation:
            typeof contact_person_designation ===
              "string" &&
            contact_person_designation.trim()
              ? contact_person_designation.trim()
              : null,

          contact_person_email:
            typeof contact_person_email === "string" &&
            contact_person_email.trim()
              ? contact_person_email
                  .trim()
                  .toLowerCase()
              : null,

          contact_person_phone:
            typeof contact_person_phone === "string" &&
            contact_person_phone.trim()
              ? contact_person_phone.trim()
              : null,

          updated_at:
            new Date().toISOString(),
        })
        .eq("user_id", userId)
        .select("*")
        .single();

      if (error) {
        console.error(
          "❌ PATCH recruiter profile:",
          error
        );

        return res.status(500).json({
          success: false,
          error: error.message,
        });
      }

      return res.status(200).json({
        success: true,
        message:
          "Company information updated successfully",
        profile: data,
      });
    } catch (error) {
      console.error(
        "❌ PATCH /api/recruiter/profile:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to update recruiter profile",
      });
    }
  }
);


// ======================================================
// RECRUITMENT DRIVES
// ======================================================


// ======================================================
// HELPER: GET DRIVE + PERMISSIONS
// ======================================================

async function getDrivePermission(
  driveId,
  recruiterId
) {
  const {
    data: drive,
    error: driveError,
  } = await supabaseAdmin
    .from("recruitment_drives")
    .select("*")
    .eq("id", driveId)
    .eq("recruiter_id", recruiterId)
    .maybeSingle();

  if (driveError) {
    throw driveError;
  }

  if (!drive) {
    return null;
  }

  // --------------------------------------------------
  // FOUR MONTH CHECK
  // --------------------------------------------------

  const createdAt =
    new Date(drive.created_at);

  const fourMonthsAgo =
    new Date();

  fourMonthsAgo.setMonth(
    fourMonthsAgo.getMonth() - 4
  );

  const fourMonthsCompleted =
    createdAt <= fourMonthsAgo;

  // --------------------------------------------------
  // APPROVED CHANGE REQUEST
  // --------------------------------------------------

  const {
    data: approvedRequest,
    error:
      approvedRequestError,
  } = await supabaseAdmin
    .from("drive_change_requests")
    .select(`
      id,
      status,
      reviewed_by,
      review_message,
      reviewed_at
    `)
    .eq("drive_id", driveId)
    .eq(
      "recruiter_id",
      recruiterId
    )
    .eq(
      "status",
      "approved"
    )
    .order("reviewed_at", {
      ascending: false,
    })
    .limit(1)
    .maybeSingle();

  if (approvedRequestError) {
    throw approvedRequestError;
  }

  const approved =
    !!approvedRequest;

  const canModify =
    fourMonthsCompleted ||
    approved;

  return {
    drive,

    permissions: {
      can_view: true,

      can_edit:
        canModify,

      can_update:
        canModify,

      can_delete:
        canModify,

      can_request_change:
        !fourMonthsCompleted &&
        !approved,

      four_months_completed:
        fourMonthsCompleted,

      approved_change_request:
        approved,
    },

    approved_change_request:
      approvedRequest || null,
  };
}


// ======================================================
// POST /api/recruiter/drives
// CREATE
// ======================================================

app.post(
  "/api/recruiter/drives",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;

      const body =
        req.body || {};

      const {
        title,
        recruitment_type,
        job_role,
        job_description,
        required_qualification,
        required_specialization,
        required_experience,
        openings,
        salary_min,
        salary_max,
        salary_type,
        work_mode,
        job_location,
      } = body;

      // --------------------------------------------------
      // REQUIRED TEXT
      // --------------------------------------------------

      const requiredTextFields = {
        title:
          "Drive title is required",

        recruitment_type:
          "Recruitment type is required",

        job_role:
          "Job role is required",

        job_description:
          "Job description is required",

        required_qualification:
          "Required qualification is required",

        required_specialization:
          "Required specialization is required",

        required_experience:
          "Required experience is required",

        salary_type:
          "Salary type is required",

        work_mode:
          "Work mode is required",

        job_location:
          "Job location is required",
      };

      for (
        const [field, message]
        of Object.entries(
          requiredTextFields
        )
      ) {
        if (
          typeof body[field] !==
            "string" ||
          !body[field].trim()
        ) {
          return res.status(400).json({
            success: false,
            error: message,
          });
        }
      }

      // --------------------------------------------------
      // OPENINGS
      // --------------------------------------------------

      const finalOpenings =
        Number(openings);

      if (
        !Number.isInteger(
          finalOpenings
        ) ||
        finalOpenings < 1
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Openings must be a positive whole number",
        });
      }

      // --------------------------------------------------
      // SALARY
      // --------------------------------------------------

      const finalSalaryMin =
        Number(salary_min);

      const finalSalaryMax =
        Number(salary_max);

      if (
        !Number.isFinite(
          finalSalaryMin
        ) ||
        finalSalaryMin < 0
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Minimum salary must be a valid non-negative number",
        });
      }

      if (
        !Number.isFinite(
          finalSalaryMax
        ) ||
        finalSalaryMax < 0
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Maximum salary must be a valid non-negative number",
        });
      }

      if (
        finalSalaryMin >
        finalSalaryMax
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Minimum salary cannot be greater than maximum salary",
        });
      }

      // --------------------------------------------------
      // RECRUITER
      // --------------------------------------------------

      const recruiter =
        await getRecruiterProfile(
          userId
        );

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      // --------------------------------------------------
      // VERIFICATION
      // --------------------------------------------------

      if (
        recruiter.company_verified !==
        true
      ) {
        return res.status(403).json({
          success: false,
          error:
            "Recruitment Drive access is locked until your company is verified",
        });
      }

      // --------------------------------------------------
      // INSERT
      // --------------------------------------------------

      const {
        data,
        error,
      } = await supabaseAdmin
        .from("recruitment_drives")
        .insert({
          recruiter_id:
            recruiter.id,

          title:
            title.trim(),

          recruitment_type:
            recruitment_type.trim(),

          job_role:
            job_role.trim(),

          job_description:
            job_description.trim(),

          required_qualification:
            required_qualification.trim(),

          required_specialization:
            required_specialization.trim(),

          required_experience:
            required_experience.trim(),

          openings:
            finalOpenings,

          salary_min:
            finalSalaryMin,

          salary_max:
            finalSalaryMax,

          salary_type:
            salary_type.trim(),

          work_mode:
            work_mode.trim(),

          job_location:
            job_location.trim(),

          // Platform controlled
          status:
            "active",
        })
        .select("*")
        .single();

      if (error) {
        console.error(
          "❌ POST recruitment drive:",
          error
        );

        return res.status(500).json({
          success: false,
          error: error.message,
        });
      }

      return res.status(201).json({
        success: true,
        message:
          "Recruitment drive created successfully",
        drive: data,
        permissions: {
          can_view: true,
          can_edit: false,
          can_update: false,
          can_delete: false,
          can_request_change: true,
          four_months_completed:
            false,
          approved_change_request:
            false,
        },
      });
    } catch (error) {
      console.error(
        "❌ POST /api/recruiter/drives:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to create recruitment drive",
      });
    }
  }
);


// ======================================================
// GET /api/recruiter/drives
// OWN DRIVES
// ======================================================

app.get(
  "/api/recruiter/drives",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;

      const recruiter =
        await getRecruiterProfile(
          userId
        );

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      if (
        recruiter.company_verified !==
        true
      ) {
        return res.status(403).json({
          success: false,
          error:
            "Recruitment Drive access is locked until your company is verified",
        });
      }

      const {
        data: drives,
        error,
      } = await supabaseAdmin
        .from("recruitment_drives")
        .select("*")
        .eq(
          "recruiter_id",
          recruiter.id
        )
        .order("created_at", {
          ascending: false,
        });

      if (error) {
        console.error(
          "❌ GET recruitment drives:",
          error
        );

        return res.status(500).json({
          success: false,
          error: error.message,
        });
      }

      const drivesWithPermissions =
        await Promise.all(
          (drives || []).map(
            async (drive) => {
              const result =
                await getDrivePermission(
                  drive.id,
                  recruiter.id
                );

              return {
                ...drive,
                permissions:
                  result.permissions,
                approved_change_request:
                  result.approved_change_request,
              };
            }
          )
        );

      return res.status(200).json({
        success: true,

        company: {
          id: recruiter.id,
          company_name:
            recruiter.company_name,
          company_verified:
            recruiter.company_verified,
          status:
            recruiter.status,
        },

        drives:
          drivesWithPermissions,
      });
    } catch (error) {
      console.error(
        "❌ GET /api/recruiter/drives:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to load recruitment drives",
      });
    }
  }
);


// ======================================================
// GET /api/recruiter/drives/:id
// ======================================================

app.get(
  "/api/recruiter/drives/:id",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;
      const driveId =
        req.params.id;

      if (!driveId) {
        return res.status(400).json({
          success: false,
          error:
            "Drive ID is required",
        });
      }

      const recruiter =
        await getRecruiterProfile(
          userId
        );

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      const result =
        await getDrivePermission(
          driveId,
          recruiter.id
        );

      if (!result) {
        return res.status(404).json({
          success: false,
          error:
            "Recruitment drive not found",
        });
      }

      return res.status(200).json({
        success: true,

        company: {
          id: recruiter.id,
          company_name:
            recruiter.company_name,
          company_verified:
            recruiter.company_verified,
          status:
            recruiter.status,
        },

        drive:
          result.drive,

        permissions:
          result.permissions,

        approved_change_request:
          result.approved_change_request,
      });
    } catch (error) {
      console.error(
        "❌ GET /api/recruiter/drives/:id:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to load recruitment drive",
      });
    }
  }
);


// ======================================================
// PATCH /api/recruiter/drives/:id
// ======================================================

app.patch(
  "/api/recruiter/drives/:id",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;
      const driveId =
        req.params.id;

      const recruiter =
        await getRecruiterProfile(
          userId
        );

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      const result =
        await getDrivePermission(
          driveId,
          recruiter.id
        );

      if (!result) {
        return res.status(404).json({
          success: false,
          error:
            "Recruitment drive not found",
        });
      }

      if (
        !result.permissions.can_update
      ) {
        return res.status(403).json({
          success: false,

          error:
            "This recruitment drive cannot be updated yet. Complete 4 months or receive administrator approval for your change request.",

          permissions:
            result.permissions,
        });
      }

      const allowedFields = [
        "title",
        "recruitment_type",
        "job_role",
        "job_description",
        "required_qualification",
        "required_specialization",
        "required_experience",
        "openings",
        "salary_min",
        "salary_max",
        "salary_type",
        "work_mode",
        "job_location",
      ];

      const body =
        req.body || {};

      const updateData = {};

      for (
        const field of allowedFields
      ) {
        if (
          body[field] !==
          undefined
        ) {
          updateData[field] =
            typeof body[field] ===
            "string"
              ? body[field].trim()
              : body[field];
        }
      }

      if (
        Object.keys(updateData)
          .length === 0
      ) {
        return res.status(400).json({
          success: false,
          error:
            "No valid fields provided for update",
        });
      }

      const textFields = [
        "title",
        "recruitment_type",
        "job_role",
        "job_description",
        "required_qualification",
        "required_specialization",
        "required_experience",
        "salary_type",
        "work_mode",
        "job_location",
      ];

      for (
        const field of textFields
      ) {
        if (
          updateData[field] !==
            undefined &&
          !String(
            updateData[field]
          ).trim()
        ) {
          return res.status(400).json({
            success: false,
            error:
              `${field} cannot be empty`,
          });
        }
      }

      if (
        updateData.openings !==
        undefined
      ) {
        const value =
          Number(
            updateData.openings
          );

        if (
          !Number.isInteger(
            value
          ) ||
          value < 1
        ) {
          return res.status(400).json({
            success: false,
            error:
              "Openings must be a positive whole number",
          });
        }

        updateData.openings =
          value;
      }

      if (
        updateData.salary_min !==
        undefined
      ) {
        const value =
          Number(
            updateData.salary_min
          );

        if (
          !Number.isFinite(
            value
          ) ||
          value < 0
        ) {
          return res.status(400).json({
            success: false,
            error:
              "Minimum salary must be a valid non-negative number",
          });
        }

        updateData.salary_min =
          value;
      }

      if (
        updateData.salary_max !==
        undefined
      ) {
        const value =
          Number(
            updateData.salary_max
          );

        if (
          !Number.isFinite(
            value
          ) ||
          value < 0
        ) {
          return res.status(400).json({
            success: false,
            error:
              "Maximum salary must be a valid non-negative number",
          });
        }

        updateData.salary_max =
          value;
      }

      const finalSalaryMin =
        updateData.salary_min !==
        undefined
          ? Number(
              updateData.salary_min
            )
          : Number(
              result.drive.salary_min
            );

      const finalSalaryMax =
        updateData.salary_max !==
        undefined
          ? Number(
              updateData.salary_max
            )
          : Number(
              result.drive.salary_max
            );

      if (
        Number.isFinite(
          finalSalaryMin
        ) &&
        Number.isFinite(
          finalSalaryMax
        ) &&
        finalSalaryMin >
          finalSalaryMax
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Minimum salary cannot be greater than maximum salary",
        });
      }

      /*
       * Never accept:
       *
       * id
       * recruiter_id
       * status
       * created_at
       * updated_at
       */
      updateData.updated_at =
        new Date().toISOString();

      const {
        data,
        error,
      } = await supabaseAdmin
        .from("recruitment_drives")
        .update(updateData)
        .eq(
          "id",
          driveId
        )
        .eq(
          "recruiter_id",
          recruiter.id
        )
        .select("*")
        .single();

      if (error) {
        console.error(
          "❌ PATCH recruitment drive:",
          error
        );

        return res.status(500).json({
          success: false,
          error: error.message,
        });
      }

      return res.status(200).json({
        success: true,
        message:
          "Recruitment drive updated successfully",
        drive: data,
        permissions:
          result.permissions,
      });
    } catch (error) {
      console.error(
        "❌ PATCH /api/recruiter/drives/:id:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to update recruitment drive",
      });
    }
  }
);


// ======================================================
// DELETE /api/recruiter/drives/:id
// ======================================================

app.delete(
  "/api/recruiter/drives/:id",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;
      const driveId =
        req.params.id;

      const recruiter =
        await getRecruiterProfile(
          userId
        );

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      const result =
        await getDrivePermission(
          driveId,
          recruiter.id
        );

      if (!result) {
        return res.status(404).json({
          success: false,
          error:
            "Recruitment drive not found",
        });
      }

      if (
        !result.permissions.can_delete
      ) {
        return res.status(403).json({
          success: false,
          error:
            "This recruitment drive cannot be deleted yet. Complete 4 months or receive administrator approval for your change request.",
          permissions:
            result.permissions,
        });
      }

      const {
        error,
      } = await supabaseAdmin
        .from("recruitment_drives")
        .delete()
        .eq(
          "id",
          driveId
        )
        .eq(
          "recruiter_id",
          recruiter.id
        );

      if (error) {
        console.error(
          "❌ DELETE recruitment drive:",
          error
        );

        return res.status(500).json({
          success: false,
          error: error.message,
        });
      }

      return res.status(200).json({
        success: true,
        message:
          "Recruitment drive deleted successfully",
      });
    } catch (error) {
      console.error(
        "❌ DELETE /api/recruiter/drives/:id:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to delete recruitment drive",
      });
    }
  }
);


// ======================================================
// POST /api/recruiter/drives/:id/change-request
// ======================================================

app.post(
  "/api/recruiter/drives/:id/change-request",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;
      const driveId =
        req.params.id;

      const body =
        req.body || {};

      const {
        issue,
        requested_changes,
      } = body;

      if (
        typeof issue !==
          "string" ||
        !issue.trim()
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Issue is required",
        });
      }

      const recruiter =
        await getRecruiterProfile(
          userId
        );

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      const result =
        await getDrivePermission(
          driveId,
          recruiter.id
        );

      if (!result) {
        return res.status(404).json({
          success: false,
          error:
            "Recruitment drive not found",
        });
      }

      if (
        result.permissions
          .four_months_completed
      ) {
        return res.status(400).json({
          success: false,
          error:
            "This drive can already be changed directly because 4 months have been completed",
        });
      }

      if (
        result.permissions
          .approved_change_request
      ) {
        return res.status(400).json({
          success: false,
          error:
            "This drive already has an approved change request",
        });
      }

      const {
        data: pendingRequest,
        error:
          pendingError,
      } = await supabaseAdmin
        .from(
          "drive_change_requests"
        )
        .select(
          "id,status"
        )
        .eq(
          "drive_id",
          driveId
        )
        .eq(
          "recruiter_id",
          recruiter.id
        )
        .eq(
          "status",
          "pending"
        )
        .maybeSingle();

      if (pendingError) {
        throw pendingError;
      }

      if (pendingRequest) {
        return res.status(409).json({
          success: false,
          error:
            "A change request is already pending for this drive",
          request:
            pendingRequest,
        });
      }

      const {
        data,
        error,
      } = await supabaseAdmin
        .from(
          "drive_change_requests"
        )
        .insert({
          drive_id:
            driveId,

          recruiter_id:
            recruiter.id,

          issue:
            issue.trim(),

          requested_changes:
            typeof requested_changes ===
              "string" &&
            requested_changes.trim()
              ? requested_changes.trim()
              : null,

          status:
            "pending",
        })
        .select("*")
        .single();

      if (error) {
        console.error(
          "❌ Create drive change request:",
          error
        );

        if (
          error.code ===
          "23505"
        ) {
          return res.status(409).json({
            success: false,
            error:
              "A change request is already pending for this drive",
          });
        }

        return res.status(500).json({
          success: false,
          error:
            error.message,
        });
      }

      return res.status(201).json({
        success: true,
        message:
          "Change request submitted successfully",
        request:
          data,
      });
    } catch (error) {
      console.error(
        "❌ POST change request:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to create change request",
      });
    }
  }
);


// ======================================================
// GET /api/recruiter/change-requests
// ======================================================

app.get(
  "/api/recruiter/change-requests",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user.id;

      const recruiter =
        await getRecruiterProfile(
          userId
        );

      if (!recruiter) {
        return res.status(404).json({
          success: false,
          error:
            "Recruiter profile not found",
        });
      }

      const {
        data,
        error,
      } = await supabaseAdmin
        .from(
          "drive_change_requests"
        )
        .select(`
          id,
          drive_id,
          recruiter_id,
          issue,
          requested_changes,
          status,
          reviewed_by,
          review_message,
          created_at,
          reviewed_at,
          recruitment_drives (
            id,
            title,
            job_role,
            status
          )
        `)
        .eq(
          "recruiter_id",
          recruiter.id
        )
        .order(
          "created_at",
          {
            ascending: false,
          }
        );

      if (error) {
        console.error(
          "❌ GET change requests:",
          error
        );

        return res.status(500).json({
          success: false,
          error:
            error.message,
        });
      }

      return res.status(200).json({
        success: true,
        requests:
          data || [],
      });
    } catch (error) {
      console.error(
        "❌ GET /api/recruiter/change-requests:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to load change requests",
      });
    }
  }
);
// ======================================================
// GET EXAMS
// ======================================================
// ======================================================
// GET EXAMS
// ======================================================

app.get("/exams", async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("exams")
      .select(`
        id,
        title,
        exam_date,
        exam_fees,
        already_give_exam_fees,
        status,
        created_at
      `)
      .neq("status", "draft")
      .order("exam_date", {
        ascending: true,
        nullsFirst: false,
      });

    if (error) {
      console.error("❌ Supabase GET /exams:", error);

      return res.status(500).json({
        success: false,
        error: error.message,
      });
    }

    return res.status(200).json({
      success: true,
      exams: data || [],
    });

  } catch (err) {
    console.error("❌ GET /exams:", err);

    return res.status(500).json({
      success: false,
      error:
        err instanceof Error
          ? err.message
          : "Failed to fetch exams",
    });
  }
});

// ======================================================
// GET EXAM PAPERS
// ======================================================

app.get(
  "/exams/:examId/papers",
  async (req, res) => {

    try {

      const { examId } = req.params;

      if (!isUUID(examId)) {
        return res.status(400).json({
          success: false,
          error: "Invalid exam ID",
        });
      }


      const {
        data,
        error,
      } = await supabase
        .from("exam_papers")
        .select(`
          id,
          exam_id,
          paper_date,
          paper_name,
          total_marks,
          created_at
        `)
        .eq("exam_id", examId)
        .order(
          "paper_date",
          { ascending: true }
        );


      if (error) {
        throw error;
      }


      return res.json({
        success: true,
        papers: data || [],
      });

    } catch (err) {

      console.error(
        "❌ GET exam papers:",
        err
      );

      return res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);


// ======================================================
// PRE-CHECKOUT EXAM
// ======================================================

app.post(
  "/exam/pre-checkout",
  requireAuth,
  async (req, res) => {

    try {

      const userId = req.user.id;

      const {
        exam_id,
      } = req.body;


      if (!exam_id) {
        return res.status(400).json({
          success: false,
          error: "exam_id is required",
        });
      }


      if (!isUUID(exam_id)) {
        return res.status(400).json({
          success: false,
          error: "Invalid exam_id",
        });
      }


      // Make sure user exists
      await ensureUserExists(userId);


      // -----------------------------------------------
      // RPC
      // -----------------------------------------------

      const {
        data,
        error,
      } =
        await supabase.rpc(
          "pre_checkout_exam",
          {
            p_user_id: userId,
            p_exam_id: exam_id,
          }
        );


      if (error) {
        console.error(
          "pre_checkout_exam RPC error:",
          error
        );

        return res.status(400).json({
          success: false,
          error: error.message,
        });
      }


      const checkout =
        Array.isArray(data)
          ? data[0]
          : data;


      if (!checkout) {
        return res.status(400).json({
          success: false,
          error:
            "Unable to create checkout",
        });
      }


      return res.json({
        success: true,
        checkout: {
          checkout_id:
            checkout.checkout_id,

          registration_id:
            checkout.registration_id,

          exam_id:
            checkout.exam_id,

          amount:
            checkout.amount,

          currency:
            checkout.currency,

          expires_at:
            checkout.expires_at,
        },
      });

    } catch (err) {

      console.error(
        "❌ /exam/pre-checkout:",
        err
      );

      return res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);


// ======================================================
// CREATE RAZORPAY ORDER
// ======================================================

// ======================================================
// CREATE RAZORPAY ORDER
// ======================================================

app.post(
  "/exam/create-order",
  requireAuth,
  async (req, res) => {
    try {
      // Razorpay must be configured
      if (!razorpay) {
        return res.status(503).json({
          success: false,
          error: "Razorpay is not configured",
        });
      }

      const userId = req.user.id;
      const { checkout_id } = req.body;

      // ------------------------------------------------
      // Validate checkout_id
      // ------------------------------------------------

      if (!checkout_id) {
        return res.status(400).json({
          success: false,
          error: "checkout_id is required",
        });
      }

      if (!isUUID(checkout_id)) {
        return res.status(400).json({
          success: false,
          error: "Invalid checkout_id",
        });
      }

      // ------------------------------------------------
      // Get checkout
      // IMPORTANT:
      // total_amount was already selected by
      // pre_checkout_exam():
      //
      // first exam:
      //     exam_fees
      //
      // previous exam already given:
      //     already_give_exam_fees
      // ------------------------------------------------

      const {
        data: checkout,
        error: checkoutError,
      } = await supabaseAdmin
        .from("checkout_sessions")
        .select(`
          id,
          user_id,
          exam_id,
          total_amount,
          currency,
          status,
          expires_at
        `)
        .eq("id", checkout_id)
        .eq("user_id", userId)
        .maybeSingle();

      if (checkoutError) {
        console.error(
          "❌ Checkout lookup error:",
          checkoutError
        );

        return res.status(500).json({
          success: false,
          error: "Unable to load checkout",
        });
      }

      if (!checkout) {
        return res.status(404).json({
          success: false,
          error: "Checkout not found",
        });
      }

      // ------------------------------------------------
      // Checkout must still be pending
      // ------------------------------------------------

      if (checkout.status !== "pending") {
        return res.status(400).json({
          success: false,
          error: "Checkout is no longer pending",
        });
      }

      // ------------------------------------------------
      // Checkout expiry
      // ------------------------------------------------

      if (
        !checkout.expires_at ||
        new Date(checkout.expires_at) <= new Date()
      ) {
        return res.status(400).json({
          success: false,
          error: "Checkout has expired",
        });
      }

      // ------------------------------------------------
      // Validate amount
      // ------------------------------------------------

      const totalAmount = Number(
        checkout.total_amount
      );

      if (
        !Number.isFinite(totalAmount) ||
        totalAmount <= 0
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid checkout amount",
        });
      }

      // Razorpay uses paise
      const amountPaise = Math.round(
        totalAmount * 100
      );

      if (amountPaise <= 0) {
        return res.status(400).json({
          success: false,
          error: "Invalid payment amount",
        });
      }

      // ------------------------------------------------
      // Create Razorpay order
      // ------------------------------------------------

      const order =
        await razorpay.orders.create({
          amount: amountPaise,

          currency:
            checkout.currency || "INR",

          receipt: checkout.id,

          notes: {
            user_id: userId,
            exam_id: checkout.exam_id,
            checkout_id: checkout.id,
          },
        });

      // ------------------------------------------------
      // Save payment record
      // ------------------------------------------------

      const {
        error: paymentInsertError,
      } = await supabaseAdmin
        .from("razorpay_payments")
        .insert({
          user_id: userId,

          razorpay_order_id:
            order.id,

          exam_id:
            checkout.exam_id,

          amount:
            totalAmount,

          currency:
            checkout.currency || "INR",

          status: "created",
        });

      if (paymentInsertError) {
        console.error(
          "❌ Payment DB insert error:",
          paymentInsertError
        );

        return res.status(500).json({
          success: false,
          error:
            "Unable to create payment record",
        });
      }

      // ------------------------------------------------
      // Return order
      // ------------------------------------------------

      return res.status(200).json({
        success: true,

        order: {
          id: order.id,
          amount: order.amount,
          currency: order.currency,
        },

        checkout: {
          checkout_id:
            checkout.id,

          exam_id:
            checkout.exam_id,

          amount:
            totalAmount,

          currency:
            checkout.currency || "INR",

          expires_at:
            checkout.expires_at,
        },

        razorpay_key:
          process.env.RAZORPAY_KEY_ID,
      });

    } catch (err) {
      console.error(
        "❌ /exam/create-order:",
        err
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to create Razorpay order",
      });
    }
  }
);


// ======================================================
// VERIFY + FINALIZE EXAM PAYMENT
// ======================================================

// ======================================================
// VERIFY + FINALIZE EXAM PAYMENT
//
// IMPORTANT:
//
// Checkout expiry does NOT invalidate a payment.
//
// Example:
//
// 10:00  checkout created
// 10:05  Razorpay order created
// 10:12  checkout expires
// 10:14  user completes payment
// 10:15  this endpoint is called
//
// If the Razorpay payment is captured and belongs to
// this checkout, the registration is CONFIRMED.
//
// ======================================================

app.post(
  "/exam/verify-payment",
  requireAuth,
  async (req, res) => {
    try {
      // ==================================================
      // RAZORPAY CONFIG
      // ==================================================

      if (!razorpay) {
        return res.status(503).json({
          success: false,
          code: "RAZORPAY_NOT_CONFIGURED",
          error: "Razorpay is not configured",
        });
      }

      if (!process.env.RAZORPAY_KEY_SECRET) {
        return res.status(500).json({
          success: false,
          code: "RAZORPAY_SECRET_NOT_CONFIGURED",
          error:
            "Razorpay secret is not configured",
        });
      }

      const userId = req.user.id;

      const {
        checkout_id,
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
      } = req.body;

      // ==================================================
      // 1. VALIDATE REQUEST
      // ==================================================

      if (!checkout_id) {
        return res.status(400).json({
          success: false,
          code: "CHECKOUT_ID_REQUIRED",
          error: "checkout_id is required",
        });
      }

      if (!isUUID(checkout_id)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_CHECKOUT_ID",
          error: "Invalid checkout_id",
        });
      }

      if (
        typeof razorpay_order_id !== "string" ||
        !razorpay_order_id.trim()
      ) {
        return res.status(400).json({
          success: false,
          code: "ORDER_ID_REQUIRED",
          error:
            "razorpay_order_id is required",
        });
      }

      if (
        typeof razorpay_payment_id !== "string" ||
        !razorpay_payment_id.trim()
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_ID_REQUIRED",
          error:
            "razorpay_payment_id is required",
        });
      }

      if (
        typeof razorpay_signature !== "string" ||
        !razorpay_signature.trim()
      ) {
        return res.status(400).json({
          success: false,
          code: "SIGNATURE_REQUIRED",
          error:
            "razorpay_signature is required",
        });
      }

      // ==================================================
      // 2. LOAD CHECKOUT
      //
      // User can only access their own checkout.
      // ==================================================

      const {
        data: checkout,
        error: checkoutError,
      } = await supabaseAdmin
        .from("checkout_sessions")
        .select(`
          id,
          user_id,
          exam_id,
          total_amount,
          currency,
          status,
          expires_at
        `)
        .eq("id", checkout_id)
        .eq("user_id", userId)
        .maybeSingle();

      if (checkoutError) {
        console.error(
          "❌ Checkout lookup error:",
          checkoutError
        );

        return res.status(500).json({
          success: false,
          code: "CHECKOUT_LOOKUP_FAILED",
          error:
            "Unable to verify checkout",
        });
      }

      if (!checkout) {
        return res.status(404).json({
          success: false,
          code: "CHECKOUT_NOT_FOUND",
          error: "Checkout not found",
        });
      }

      // ==================================================
      // IMPORTANT:
      //
      // DO NOT reject because checkout.expires_at has
      // passed.
      //
      // An already-created Razorpay order may still be
      // successfully paid after checkout expiry.
      // ==================================================

      const checkoutExpired =
        !checkout.expires_at ||
        new Date(checkout.expires_at) <=
          new Date();

      if (checkoutExpired) {
        console.warn(
          "⚠️ Checkout expired but payment verification is continuing",
          {
            checkout_id,
            user_id: userId,
            exam_id: checkout.exam_id,
            expires_at: checkout.expires_at,
            razorpay_order_id,
            razorpay_payment_id,
          }
        );
      }

      // ==================================================
      // 3. FIND LOCAL PAYMENT RECORD
      //
      // The Razorpay order must have been created by
      // OUR server for this checkout/user.
      // ==================================================

      const {
        data: paymentRecord,
        error: paymentLookupError,
      } = await supabaseAdmin
        .from("razorpay_payments")
        .select(`
          id,
          checkout_id,
          user_id,
          exam_id,
          razorpay_order_id,
          razorpay_payment_id,
          amount,
          currency,
          status,
          registration_id
        `)
        .eq("checkout_id", checkout_id)
        .eq("user_id", userId)
        .eq(
          "razorpay_order_id",
          razorpay_order_id
        )
        .maybeSingle();

      if (paymentLookupError) {
        console.error(
          "❌ Payment lookup error:",
          paymentLookupError
        );

        return res.status(500).json({
          success: false,
          code: "PAYMENT_LOOKUP_FAILED",
          error:
            "Unable to verify payment record",
        });
      }

      if (!paymentRecord) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_NOT_LINKED_TO_CHECKOUT",
          error:
            "This Razorpay order does not belong to this checkout",
        });
      }

      // ==================================================
      // 4. VERIFY LOCAL OWNERSHIP
      // ==================================================

      if (
        paymentRecord.user_id !== userId
      ) {
        return res.status(403).json({
          success: false,
          code: "PAYMENT_USER_MISMATCH",
          error:
            "Payment does not belong to this user",
        });
      }

      if (
        paymentRecord.checkout_id !==
        checkout.id
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_CHECKOUT_MISMATCH",
          error:
            "Payment does not belong to this checkout",
        });
      }

      if (
        paymentRecord.exam_id !==
        checkout.exam_id
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_EXAM_MISMATCH",
          error:
            "Payment examination does not match checkout",
        });
      }

      // ==================================================
      // 5. VERIFY PAYMENT ID
      //
      // If a payment ID was already saved, it must be the
      // same payment.
      // ==================================================

      if (
        paymentRecord.razorpay_payment_id &&
        paymentRecord.razorpay_payment_id !==
          razorpay_payment_id
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_ID_MISMATCH",
          error:
            "Payment ID does not match this payment order",
        });
      }

      // ==================================================
      // 6. VERIFY RAZORPAY SIGNATURE
      // ==================================================

      const generatedSignature =
        crypto
          .createHmac(
            "sha256",
            process.env.RAZORPAY_KEY_SECRET
          )
          .update(
            `${razorpay_order_id}|${razorpay_payment_id}`
          )
          .digest("hex");

      let signatureValid = false;

      try {
        const generatedBuffer =
          Buffer.from(
            generatedSignature,
            "utf8"
          );

        const receivedBuffer =
          Buffer.from(
            razorpay_signature,
            "utf8"
          );

        if (
          generatedBuffer.length ===
          receivedBuffer.length
        ) {
          signatureValid =
            crypto.timingSafeEqual(
              generatedBuffer,
              receivedBuffer
            );
        }
      } catch {
        signatureValid = false;
      }

      if (!signatureValid) {
        return res.status(400).json({
          success: false,
          code: "INVALID_SIGNATURE",
          error:
            "Invalid Razorpay payment signature",
        });
      }

      // ==================================================
      // 7. FETCH ACTUAL RAZORPAY ORDER
      // ==================================================

      let razorpayOrder;

      try {
        razorpayOrder =
          await razorpay.orders.fetch(
            razorpay_order_id
          );
      } catch (err) {
        console.error(
          "❌ Razorpay order fetch error:",
          err
        );

        return res.status(400).json({
          success: false,
          code: "RAZORPAY_ORDER_NOT_FOUND",
          error:
            "Unable to verify Razorpay order",
        });
      }

      if (
        !razorpayOrder ||
        razorpayOrder.id !==
          razorpay_order_id
      ) {
        return res.status(400).json({
          success: false,
          code: "ORDER_VERIFICATION_FAILED",
          error:
            "Razorpay order verification failed",
        });
      }

      // ==================================================
      // 8. VERIFY RAZORPAY ORDER NOTES
      //
      // Your create-order endpoint should create:
      //
      // notes: {
      //   user_id,
      //   exam_id,
      //   checkout_id
      // }
      // ==================================================

      const notes =
        razorpayOrder.notes || {};

      if (
        notes.checkout_id &&
        notes.checkout_id !==
          checkout_id
      ) {
        return res.status(400).json({
          success: false,
          code: "ORDER_CHECKOUT_MISMATCH",
          error:
            "Razorpay order does not belong to this checkout",
        });
      }

      if (
        notes.user_id &&
        notes.user_id !==
          userId
      ) {
        return res.status(403).json({
          success: false,
          code: "ORDER_USER_MISMATCH",
          error:
            "Razorpay order does not belong to this user",
        });
      }

      if (
        notes.exam_id &&
        notes.exam_id !==
          checkout.exam_id
      ) {
        return res.status(400).json({
          success: false,
          code: "ORDER_EXAM_MISMATCH",
          error:
            "Razorpay order does not belong to this examination",
        });
      }

      // ==================================================
      // 9. VERIFY ORDER AMOUNT
      // ==================================================

      const checkoutAmount =
        Number(checkout.total_amount);

      if (
        !Number.isFinite(checkoutAmount) ||
        checkoutAmount <= 0
      ) {
        return res.status(400).json({
          success: false,
          code: "INVALID_CHECKOUT_AMOUNT",
          error:
            "Invalid checkout amount",
        });
      }

      const expectedAmountPaise =
        Math.round(
          checkoutAmount * 100
        );

      if (
        Number(razorpayOrder.amount) !==
        expectedAmountPaise
      ) {
        return res.status(400).json({
          success: false,
          code: "ORDER_AMOUNT_MISMATCH",
          error:
            "Razorpay order amount does not match checkout",
        });
      }

      // ==================================================
      // 10. VERIFY ORDER CURRENCY
      // ==================================================

      const checkoutCurrency =
        checkout.currency || "INR";

      if (
        razorpayOrder.currency !==
        checkoutCurrency
      ) {
        return res.status(400).json({
          success: false,
          code: "ORDER_CURRENCY_MISMATCH",
          error:
            "Razorpay order currency does not match checkout",
        });
      }

      // ==================================================
      // 11. FETCH ACTUAL RAZORPAY PAYMENT
      // ==================================================

      let razorpayPayment;

      try {
        razorpayPayment =
          await razorpay.payments.fetch(
            razorpay_payment_id
          );
      } catch (err) {
        console.error(
          "❌ Razorpay payment fetch error:",
          err
        );

        return res.status(400).json({
          success: false,
          code: "RAZORPAY_PAYMENT_NOT_FOUND",
          error:
            "Unable to verify Razorpay payment",
        });
      }

      if (
        !razorpayPayment ||
        razorpayPayment.id !==
          razorpay_payment_id
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_VERIFICATION_FAILED",
          error:
            "Razorpay payment verification failed",
        });
      }

      // ==================================================
      // 12. PAYMENT MUST BELONG TO THIS ORDER
      // ==================================================

      if (
        razorpayPayment.order_id !==
        razorpay_order_id
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_ORDER_MISMATCH",
          error:
            "Payment does not belong to this Razorpay order",
        });
      }

      // ==================================================
      // 13. VERIFY PAYMENT AMOUNT
      // ==================================================

      if (
        Number(razorpayPayment.amount) !==
        expectedAmountPaise
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_AMOUNT_MISMATCH",
          error:
            "Payment amount does not match checkout",
        });
      }

      // ==================================================
      // 14. VERIFY PAYMENT CURRENCY
      // ==================================================

      if (
        razorpayPayment.currency !==
        checkoutCurrency
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_CURRENCY_MISMATCH",
          error:
            "Payment currency does not match checkout",
        });
      }

      // ==================================================
      // 15. ONLY CAPTURED PAYMENT CAN REGISTER
      //
      // THIS is the decision point.
      //
      // Checkout expiration does not matter here.
      // ==================================================

      if (
        razorpayPayment.status !==
        "captured"
      ) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_NOT_CAPTURED",
          error:
            "Payment has not been captured",
          payment_status:
            razorpayPayment.status,
        });
      }

      // ==================================================
      // 16. SAVE VERIFIED PAYMENT ID
      // ==================================================

      const {
        error: paymentUpdateError,
      } = await supabaseAdmin
        .from("razorpay_payments")
        .update({
          razorpay_payment_id:
            razorpay_payment_id,

          status:
            "paid",

          updated_at:
            new Date().toISOString(),
        })
        .eq(
          "id",
          paymentRecord.id
        )
        .eq(
          "user_id",
          userId
        );

      if (paymentUpdateError) {
        console.error(
          "❌ Payment update error:",
          paymentUpdateError
        );

        return res.status(500).json({
          success: false,
          code: "PAYMENT_UPDATE_FAILED",
          error:
            "Unable to save verified payment",
        });
      }

      // ==================================================
      // 17. FINALIZE REGISTRATION
      //
      // IMPORTANT:
      //
      // The RPC MUST NOT reject because expires_at passed.
      //
      // It should:
      //   - verify checkout/order/payment relationship
      //   - find existing registration
      //   - make registration registered
      //   - mark checkout paid
      //   - be idempotent
      // ==================================================

      const {
        data,
        error,
      } = await supabaseAdmin.rpc(
        "finalize_exam_payment",
        {
          p_user_id:
            userId,

          p_checkout_id:
            checkout_id,

          p_razorpay_order_id:
            razorpay_order_id,

          p_razorpay_payment_id:
            razorpay_payment_id,
        }
      );

      if (error) {
        console.error(
          "❌ finalize_exam_payment RPC error:",
          error
        );

        return res.status(400).json({
          success: false,
          code:
            "PAYMENT_FINALIZATION_FAILED",
          error:
            error.message ||
            "Payment finalization failed",
        });
      }

      // ==================================================
      // 18. NORMALIZE RPC RESPONSE
      // ==================================================

      const result =
        Array.isArray(data)
          ? data[0]
          : data;

      if (!result) {
        return res.status(400).json({
          success: false,
          code:
            "EMPTY_FINALIZATION_RESULT",
          error:
            "Payment finalization returned no registration",
        });
      }

      // ==================================================
      // 19. SUCCESS
      // ==================================================

      return res.status(200).json({
        success: true,

        message:
          checkoutExpired
            ? "Payment was captured after checkout expiry and has been successfully verified."
            : "Payment verified successfully.",

        payment: {
          payment_id:
            razorpay_payment_id,

          order_id:
            razorpay_order_id,

          status:
            "captured",

          captured_after_checkout_expiry:
            checkoutExpired,
        },

        checkout: {
          checkout_id:
            checkout.id,

          exam_id:
            checkout.exam_id,

          expired:
            checkoutExpired,

          status:
            "paid",
        },

        registration: {
          registration_id:
            result.registration_id,

          exam_id:
            result.exam_id,

          roll_number:
            result.roll_number,

          status:
            result.status,
        },
      });

    } catch (err) {
      console.error(
        "❌ /exam/verify-payment:",
        err
      );

      return res.status(500).json({
        success: false,
        code:
          "PAYMENT_VERIFICATION_FAILED",
        error:
          err instanceof Error
            ? err.message
            : "Payment verification failed",
      });
    }
  }
);




// ======================================================
// GET MY EXAM REGISTRATIONS
// ======================================================

app.get(
  "/user/exam-registrations",
  requireAuth,
  async (req, res) => {

    try {

      const userId = req.user.id;


      const {
        data,
        error,
      } =
        await supabase
          .from("exam_registrations")
          .select(`
            id,
            exam_id,
            roll_number,
            status,
            paid_at,
            registered_at,
            created_at,
            exams (
              id,
              title,
              exam_date,
              exam_fees
            )
          `)
          .eq("user_id", userId)
          .order(
            "created_at",
            { ascending: false }
          );


      if (error) {
        throw error;
      }


      return res.json({
        success: true,
        registrations:
          data || [],
      });

    } catch (err) {

      console.error(
        "❌ /user/exam-registrations:",
        err
      );

      return res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);




// ======================================================
// ADMIN / SUBADMIN - UPLOAD SAMPLE PAPER
// POST /admin/exams/:examId/sample-paper
//
// multipart/form-data
// field: pdf
// fields:
//   title
//   description
// ======================================================

app.post(
  "/admin/exams/:examId/sample-paper",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  uploadPdf.single("pdf"),
  async (req, res) => {
    try {
      const { examId } = req.params;

      if (!isUUID(examId)) {
        return res.status(400).json({
          success: false,
          error: "Invalid exam ID",
        });
      }

      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: "PDF file is required",
        });
      }

      const {
        title,
        description,
      } = req.body;

      if (!title?.trim()) {
        return res.status(400).json({
          success: false,
          error: "Title is required",
        });
      }

      // --------------------------------------------------
      // CHECK EXAM EXISTS
      // --------------------------------------------------

      const {
        data: exam,
        error: examError,
      } = await supabaseAdmin
        .from("exams")
        .select("id")
        .eq("id", examId)
        .maybeSingle();

      if (examError) {
        throw examError;
      }

      if (!exam) {
        return res.status(404).json({
          success: false,
          error: "Exam not found",
        });
      }

      // --------------------------------------------------
      // CREATE STORAGE PATH
      // --------------------------------------------------

      const safeName = req.file.originalname
        .replace(/[^a-zA-Z0-9._-]/g, "_");

      const filePath =
        `${examId}/${Date.now()}-${uuidv4()}-${safeName}`;

      // --------------------------------------------------
      // UPLOAD PDF
      // --------------------------------------------------

      const {
        error: uploadError,
      } = await supabaseAdmin.storage
        .from("sample-papers")
        .upload(
          filePath,
          req.file.buffer,
          {
            contentType: "application/pdf",
            upsert: false,
          }
        );

      if (uploadError) {
        throw uploadError;
      }

      // --------------------------------------------------
      // INSERT DATABASE RECORD
      // --------------------------------------------------

      const {
        data: paper,
        error: dbError,
      } = await supabaseAdmin
        .from("sample_papers")
        .insert({
          exam_id: examId,
          title: title.trim(),
          description:
            description?.trim() || null,
          pdf_path: filePath,
          pdf_file_name: req.file.originalname,
          pdf_size_bytes: req.file.size,
          uploaded_by: req.user.id,
        })
        .select(`
          id,
          exam_id,
          title,
          description,
          pdf_file_name,
          pdf_size_bytes,
          is_active,
          uploaded_by,
          created_at,
          updated_at
        `)
        .single();

      if (dbError) {
        // Delete uploaded file if DB insert fails
        await supabaseAdmin.storage
          .from("sample-papers")
          .remove([filePath]);

        throw dbError;
      }

      await logAdminAction(
        req.user.id,
        "upload_sample_paper",
        {
          exam_id: examId,
          sample_paper_id: paper.id,
          file_name: req.file.originalname,
        }
      );

      return res.status(201).json({
        success: true,
        message: "Sample paper uploaded successfully",
        paper,
      });

    } catch (err) {
      console.error(
        "❌ Upload sample paper:",
        err
      );

      return res.status(500).json({
        success: false,
        error:
          err.message ||
          "Failed to upload sample paper",
      });
    }
  }
);
// ======================================================
// GET SAMPLE PAPERS
// GET /exams/:examId/sample-papers
// ======================================================

app.get(
  "/exams/:examId/sample-papers",
  async (req, res) => {
    try {
      const { examId } = req.params;

      if (!isUUID(examId)) {
        return res.status(400).json({
          success: false,
          error: "Invalid exam ID",
        });
      }

      const {
        data,
        error,
      } = await supabaseAdmin
        .from("sample_papers")
        .select(`
          id,
          exam_id,
          title,
          description,
          pdf_file_name,
          pdf_size_bytes,
          created_at
        `)
        .eq("exam_id", examId)
        .eq("is_active", true)
        .order("created_at", {
          ascending: false,
        });

      if (error) {
        throw error;
      }

      return res.json({
        success: true,
        papers: data || [],
      });

    } catch (err) {
      console.error(
        "❌ GET sample papers:",
        err
      );

      return res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);
// ======================================================
// DOWNLOAD SAMPLE PAPER DIRECTLY
// GET /sample-papers/exam/:examId/download
// ======================================================

app.get(
  "/sample-papers/exam/:examId/download",
  requireAuth,
  async (req, res) => {
    try {
      const { examId } = req.params;

      // --------------------------------------------------
      // VALIDATE EXAM ID
      // --------------------------------------------------

      if (!isUUID(examId)) {
        return res.status(400).json({
          success: false,
          error: "Invalid exam ID",
        });
      }

      // --------------------------------------------------
      // GET LATEST ACTIVE SAMPLE PAPER FOR EXAM
      // --------------------------------------------------

      const {
        data: paper,
        error: paperError,
      } = await supabaseAdmin
        .from("sample_papers")
        .select(`
          id,
          exam_id,
          title,
          description,
          pdf_path,
          pdf_file_name,
          pdf_size_bytes,
          is_active,
          created_at,
          updated_at
        `)
        .eq("exam_id", examId)
        .eq("is_active", true)
        .order("created_at", {
          ascending: false,
        })
        .limit(1)
        .maybeSingle();

      if (paperError) {
        console.error(
          "❌ SAMPLE PAPER QUERY ERROR:",
          paperError
        );

        return res.status(500).json({
          success: false,
          error: paperError.message,
        });
      }

      // --------------------------------------------------
      // NOT FOUND
      // --------------------------------------------------

      if (!paper) {
        return res.status(404).json({
          success: false,
          error:
            "No active sample paper found for this exam",
        });
      }

      // --------------------------------------------------
      // VALIDATE PDF PATH
      // --------------------------------------------------

      if (!paper.pdf_path) {
        return res.status(500).json({
          success: false,
          error:
            "Sample paper PDF path is missing",
        });
      }

      // --------------------------------------------------
      // DOWNLOAD PDF DIRECTLY FROM PRIVATE STORAGE
      // --------------------------------------------------

      const {
        data: fileData,
        error: downloadError,
      } =
        await supabaseAdmin.storage
          .from("sample-papers")
          .download(paper.pdf_path);

      if (downloadError) {
        console.error(
          "❌ SAMPLE PAPER STORAGE DOWNLOAD ERROR:",
          downloadError
        );

        return res.status(500).json({
          success: false,
          error:
            downloadError.message ||
            "Unable to download sample paper",
        });
      }

      // --------------------------------------------------
      // VALIDATE FILE
      // --------------------------------------------------

      if (!fileData) {
        return res.status(500).json({
          success: false,
          error:
            "Sample paper file is unavailable",
        });
      }

      // --------------------------------------------------
      // CONVERT BLOB -> BUFFER
      // --------------------------------------------------

      const arrayBuffer =
        await fileData.arrayBuffer();

      const buffer =
        Buffer.from(arrayBuffer);

      // --------------------------------------------------
      // FILE NAME
      // --------------------------------------------------

      const safeFileName =
        String(
          paper.pdf_file_name ||
            "sample-paper.pdf"
        ).replace(
          /["\r\n]/g,
          ""
        );

      // --------------------------------------------------
      // DOWNLOAD HEADERS
      // --------------------------------------------------

      res.setHeader(
        "Content-Type",
        "application/pdf"
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeFileName}"`
      );

      res.setHeader(
        "Content-Length",
        String(buffer.length)
      );

      // --------------------------------------------------
      // OPTIONAL CACHE CONTROL
      // --------------------------------------------------

      res.setHeader(
        "Cache-Control",
        "private, no-store"
      );

      // --------------------------------------------------
      // SEND PDF
      // --------------------------------------------------

      return res.status(200).send(buffer);

    } catch (err) {
      console.error(
        "❌ SAMPLE PAPER DIRECT DOWNLOAD ERROR:",
        err
      );

      if (!res.headersSent) {
        return res.status(500).json({
          success: false,
          error:
            err?.message ||
            "Unable to download sample paper",
        });
      }
    }
  }
);
// ======================================================
// ======================================================
// ADMIN / SUBADMIN UPLOAD EXAM RESULT PDF
//
// Flow:
//
// PDF upload
//     ↓
// Supabase Storage
//     ↓
// exam_result_uploads
//     ↓
// Extract PDF text once
//     ↓
// Parse all candidate results
//     ↓
// exam_results
// ======================================================

app.post(
  "/admin/exams/:examId/result-pdf",

  requireAuth,

  requireAdminHierarchy([
    "admin",
    "subadmin",
  ]),

  uploadResultPdf.single("pdf"),

  async (req, res) => {
    let uploadedPath = null;
    let resultUploadId = null;

    try {
      const { examId } = req.params;

      // ==================================================
      // VALIDATE EXAM ID
      // ==================================================

      if (!isUUID(examId)) {
        return res.status(400).json({
          success: false,
          error: "Invalid exam ID",
        });
      }

      // ==================================================
      // VALIDATE FILE
      // ==================================================

      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: "PDF file is required",
        });
      }

      // ==================================================
      // PDF VALIDATION
      // ==================================================

      if (
        req.file.mimetype !== "application/pdf"
      ) {
        return res.status(400).json({
          success: false,
          error: "Only PDF files are allowed",
        });
      }

      const MAX_PDF_SIZE =
        50 * 1024 * 1024;

      if (
        req.file.size > MAX_PDF_SIZE
      ) {
        return res.status(400).json({
          success: false,
          error:
            "PDF file must not exceed 50 MB",
        });
      }

      // ==================================================
      // CHECK EXAM
      // ==================================================

      const {
        data: exam,
        error: examError,
      } =
        await supabaseAdmin
          .from("exams")
          .select("id, title")
          .eq("id", examId)
          .maybeSingle();

      if (examError) {
        return res.status(500).json({
          success: false,
          error:
            `Exam query failed: ${examError.message}`,
        });
      }

      if (!exam) {
        return res.status(404).json({
          success: false,
          error: "Exam not found",
        });
      }

      // ==================================================
      // STORAGE
      // ==================================================

      const bucket =
        "exam-results";

      const fileName =
        `${examId}/result-${Date.now()}.pdf`;

      const {
        error: uploadError,
      } =
        await supabaseAdmin
          .storage
          .from(bucket)
          .upload(
            fileName,
            req.file.buffer,
            {
              contentType:
                "application/pdf",
              upsert: false,
            }
          );

      if (uploadError) {
        return res.status(500).json({
          success: false,
          error:
            `Storage upload failed: ${uploadError.message}`,
        });
      }

      uploadedPath =
        fileName;

      // ==================================================
      // CREATE UPLOAD RECORD
      // ==================================================

      const {
        data: resultUpload,
        error: dbError,
      } =
        await supabaseAdmin
          .from("exam_result_uploads")
          .insert({
            exam_id:
              examId,

            pdf_path:
              fileName,

            pdf_file_name:
              req.file.originalname,

            pdf_size_bytes:
              req.file.size,

            extraction_status:
              "processing",

            uploaded_by:
              req.user.id,
          })
          .select(`
            id,
            exam_id,
            pdf_path,
            pdf_file_name,
            pdf_size_bytes,
            extraction_status,
            uploaded_by,
            created_at
          `)
          .single();

      if (dbError) {
        await supabaseAdmin
          .storage
          .from(bucket)
          .remove([
            fileName,
          ]);

        uploadedPath = null;

        return res.status(500).json({
          success: false,
          error:
            `Database insert failed: ${dbError.message}`,
        });
      }

      resultUploadId =
        resultUpload.id;

      // ==================================================
      // EXTRACT PDF TEXT
      // ==================================================

      const pdfBuffer =
        req.file.buffer;

      const extractedText =
        await extractResultPdfText(
          pdfBuffer
        );

      if (
        !extractedText ||
        !extractedText.trim()
      ) {
        await supabaseAdmin
          .from("exam_result_uploads")
          .update({
            extraction_status:
              "failed",

            extraction_error:
              "Could not extract text from PDF",

            updated_at:
              new Date().toISOString(),
          })
          .eq("id", resultUploadId);

        return res.status(422).json({
          success: false,
          error:
            "Could not extract text from result PDF",
        });
      }

      // ==================================================
      // PARSE ALL RESULTS
      // ==================================================

      const parsedResults =
        parseAllExamResults(
          extractedText
        );

      if (
        !parsedResults.length
      ) {
        await supabaseAdmin
          .from("exam_result_uploads")
          .update({
            extraction_status:
              "failed",

            extraction_error:
              "No candidate results could be extracted",

            updated_at:
              new Date().toISOString(),
          })
          .eq("id", resultUploadId);

        return res.status(422).json({
          success: false,
          error:
            "No candidate results could be extracted from the PDF",
        });
      }

      // ==================================================
      // DELETE OLD RESULTS
      // ==================================================

      const {
        error: deleteResultsError,
      } =
        await supabaseAdmin
          .from("exam_results")
          .delete()
          .eq("exam_id", examId);

      if (deleteResultsError) {
        await supabaseAdmin
          .from("exam_result_uploads")
          .update({
            extraction_status:
              "failed",

            extraction_error:
              deleteResultsError.message,

            updated_at:
              new Date().toISOString(),
          })
          .eq("id", resultUploadId);

        return res.status(500).json({
          success: false,
          error:
            `Unable to replace old exam results: ${deleteResultsError.message}`,
        });
      }

      // ==================================================
      // PREPARE DB ROWS
      // ==================================================

      const rows =
        parsedResults.map((item) => ({
          exam_id:
            examId,

          roll_number:
            item.roll_number,

          marks_obtained:
            item.marks_obtained,

          total_marks:
            item.total_marks,

          passing_marks:
            item.passing_marks,

          percentage:
            item.percentage,

          result:
            item.result,
        }));

      // ==================================================
      // INSERT RESULTS
      // ==================================================

      const {
        error: resultsInsertError,
      } =
        await supabaseAdmin
          .from("exam_results")
          .insert(rows);

      if (resultsInsertError) {

        await supabaseAdmin
          .from("exam_result_uploads")
          .update({
            extraction_status:
              "failed",

            extraction_error:
              resultsInsertError.message,

            updated_at:
              new Date().toISOString(),
          })
          .eq("id", resultUploadId);

        return res.status(500).json({
          success: false,
          error:
            `Unable to store exam results: ${resultsInsertError.message}`,
        });
      }

      // ==================================================
      // MARK EXTRACTION COMPLETED
      // ==================================================

      const {
        data: completedUpload,
        error: completeError,
      } =
        await supabaseAdmin
          .from("exam_result_uploads")
          .update({
            extraction_status:
              "completed",

            extraction_error:
              null,

            updated_at:
              new Date().toISOString(),
          })
          .eq("id", resultUploadId)
          .select(`
            id,
            exam_id,
            pdf_path,
            pdf_file_name,
            pdf_size_bytes,
            extraction_status,
            uploaded_by,
            created_at,
            updated_at
          `)
          .single();

      if (completeError) {
        return res.status(500).json({
          success: false,
          error:
            `Results stored but upload status could not be updated: ${completeError.message}`,
        });
      }

      // ==================================================
      // SUCCESS
      // ==================================================

      return res.status(201).json({
        success: true,

        message:
          "Result PDF uploaded and results imported successfully",

        exam: {
          id:
            exam.id,

          name:
            exam.title,
        },

        result_upload:
          completedUpload,

        result_count:
          rows.length,
      });

    } catch (err) {

      // ==================================================
      // MARK EXTRACTION FAILED
      // ==================================================

      if (resultUploadId) {
        try {
          await supabaseAdmin
            .from("exam_result_uploads")
            .update({
              extraction_status:
                "failed",

              extraction_error:
                err?.message ||
                "Unknown extraction error",

              updated_at:
                new Date().toISOString(),
            })
            .eq(
              "id",
              resultUploadId
            );
        } catch {
          // Ignore status update failure
        }
      }

      // ==================================================
      // CLEANUP STORAGE
      // ==================================================

      if (uploadedPath) {
        try {
          await supabaseAdmin
            .storage
            .from("exam-results")
            .remove([
              uploadedPath,
            ]);
        } catch {
          // Ignore cleanup failure
        }
      }

      return res.status(500).json({
        success: false,
        error:
          err?.message ||
          "Failed to upload and process result PDF",
      });
    }
  }
);
// ======================================================
// ADMIN - GET CURRENT USER ROLE
// GET /admin/my-role
// ======================================================

app.get(
  "/admin/my-role",
  requireAuth,
  async (req, res) => {
    try {
      const roles = req.user?.roles || [];
      const highest_role =
        req.user?.highest_role || null;

      return res.status(200).json({
        success: true,
        roles,
        highest_role,
      });
    } catch (err) {
      console.error(
        "❌ GET /admin/my-role:",
        err
      );

      return res.status(500).json({
        success: false,
        error: "Unable to load admin role",
      });
    }
  }
);
// ============================================================
// ADMIN - GET ALL ADMIN ROLES
// GET /admin/roles
// ============================================================

app.get(
  "/admin/roles",
  requireAuth,
  requireAdminHierarchy(["admin","subadmin","manager","support"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("admin_roles")
        .select(`
          id,
          user_id,
          role,
          created_at,
          users (
            id,
            name,
            email
          )
        `)
        .order("created_at", { ascending: false });

      if (error) {
        console.error("[Admin] GET /admin/roles:", error);

        return res.status(500).json({
          success: false,
          error: error.message,
        });
      }

      return res.status(200).json({
        success: true,
        roles: data || [],
      });
    } catch (err) {
      console.error("[Admin] GET /admin/roles exception:", err);

      return res.status(500).json({
        success: false,
        error: "Failed to fetch admin roles",
      });
    }
  }
);
// ============================================================
// POST /admin/roles/change
//
// Promote:
// {
//   "user_id": "TARGET_USER_UUID",
//   "action": "promote"
// }
//
// Demote:
// {
//   "user_id": "TARGET_USER_UUID",
//   "action": "demote"
// }
//
// ROLE HIERARCHY:
//
// user -> support -> manager -> subadmin -> admin
//
// PERMISSIONS:
//
// admin:
//   can change user/support/manager/subadmin
//   CANNOT change admin
//
// subadmin:
//   can change user/support/manager
//   CANNOT change subadmin/admin
//
// manager:
//   can change user/support
//   CANNOT change manager/subadmin/admin
//
// support:
//   CANNOT change anyone
//
// ============================================================

app.post(
  "/admin/roles/change",
  requireAuth,
  requireAdminHierarchy([
    "admin",
    "subadmin",
    "manager",
  ]),
  async (req, res) => {
    try {
      const { user_id, action } = req.body;

      // ========================================================
      // VALIDATION
      // ========================================================

      if (!user_id) {
        return res.status(400).json({
          success: false,
          error: "user_id is required",
        });
      }

      if (!["promote", "demote"].includes(action)) {
        return res.status(400).json({
          success: false,
          error: "action must be promote or demote",
        });
      }

      // ========================================================
      // ROLE HIERARCHY
      // ========================================================

      const hierarchy = [
        "user",
        "support",
        "manager",
        "subadmin",
        "admin",
      ];

      // ========================================================
      // ACTOR
      // ========================================================

      const actorRole = req.user?.highest_role;

      if (!actorRole) {
        return res.status(403).json({
          success: false,
          error: "No valid admin role",
        });
      }

      // Support is blocked by requireAdminHierarchy(), but keep
      // this check here as an additional safety layer.
      if (actorRole === "support") {
        return res.status(403).json({
          success: false,
          error: "Support cannot change roles",
        });
      }

      const actorLevel = hierarchy.indexOf(actorRole);

      // ========================================================
      // CANNOT CHANGE YOUR OWN ROLE
      // ========================================================

      if (req.user.id === user_id) {
        return res.status(403).json({
          success: false,
          error: "You cannot change your own role",
        });
      }

      // ========================================================
      // GET TARGET USER
      // ========================================================

      const { data: targetUser, error: userError } =
        await supabase
          .from("users")
          .select("id, name, email")
          .eq("id", user_id)
          .maybeSingle();

      if (userError) {
        console.error(
          "[Admin Role] Target user lookup:",
          userError
        );

        return res.status(500).json({
          success: false,
          error: userError.message,
        });
      }

      if (!targetUser) {
        return res.status(404).json({
          success: false,
          error: "User not found",
        });
      }

      // ========================================================
      // GET TARGET ADMIN ROLE
      // ========================================================

      const { data: roleRows, error: roleError } =
        await supabase
          .from("admin_roles")
          .select("id, role, created_at")
          .eq("user_id", user_id)
          .order("created_at", {
            ascending: false,
          });

      if (roleError) {
        console.error(
          "[Admin Role] Target role lookup:",
          roleError
        );

        return res.status(500).json({
          success: false,
          error: roleError.message,
        });
      }

      // ========================================================
      // NO admin_roles ROW = USER
      // ========================================================

      let currentRole = "user";
      let currentRoleRow = null;

      if (roleRows?.length) {
        /*
         * Normally one effective role should exist.
         * Find the highest one defensively.
         */
        for (const row of roleRows) {
          if (
            hierarchy.indexOf(row.role) >
            hierarchy.indexOf(currentRole)
          ) {
            currentRole = row.role;
            currentRoleRow = row;
          }
        }
      }

      const targetLevel = hierarchy.indexOf(currentRole);

      // ========================================================
      // ACTOR CANNOT CHANGE SAME OR HIGHER LEVEL
      //
      // admin     cannot change admin
      // subadmin  cannot change subadmin/admin
      // manager   cannot change manager/subadmin/admin
      //
      // This also prevents sideways role changes.
      // ========================================================

      if (targetLevel >= actorLevel) {
        return res.status(403).json({
          success: false,
          error:
            "You cannot change a user at the same or higher role level",
        });
      }

      // ========================================================
      // CALCULATE ONE-LEVEL CHANGE
      // ========================================================

      let newRole;

      if (action === "promote") {
        if (currentRole === "admin") {
          return res.status(400).json({
            success: false,
            error: "User is already admin",
          });
        }

        newRole = hierarchy[targetLevel + 1];
      }

      if (action === "demote") {
        if (currentRole === "user") {
          return res.status(400).json({
            success: false,
            error: "User is already a normal user",
          });
        }

        newRole = hierarchy[targetLevel - 1];
      }

      if (!newRole) {
        return res.status(400).json({
          success: false,
          error: "Invalid role transition",
        });
      }

      // ========================================================
      // ADD SUPPORT TO A NORMAL USER
      //
      // user -> support
      // ========================================================

      if (
        action === "promote" &&
        currentRole === "user" &&
        newRole === "support"
      ) {
        const { data, error } = await supabase
          .from("admin_roles")
          .insert({
            user_id,
            role: "support",
          })
          .select(`
            id,
            user_id,
            role,
            created_at
          `)
          .single();

        if (error) {
          console.error(
            "[Admin Role] user -> support:",
            error
          );

          return res.status(400).json({
            success: false,
            error: error.message,
          });
        }

        return res.status(201).json({
          success: true,
          action: "promote",
          previous_role: "user",
          new_role: "support",
          user: targetUser,
          role: data,
        });
      }

      // ========================================================
      // SUPPORT -> USER
      //
      // Delete admin_roles row completely.
      // ========================================================

      if (
        action === "demote" &&
        currentRole === "support" &&
        newRole === "user"
      ) {
        if (!currentRoleRow) {
          return res.status(500).json({
            success: false,
            error: "Support role record not found",
          });
        }

        const { error } = await supabase
          .from("admin_roles")
          .delete()
          .eq("id", currentRoleRow.id);

        if (error) {
          console.error(
            "[Admin Role] support -> user:",
            error
          );

          return res.status(500).json({
            success: false,
            error: error.message,
          });
        }

        return res.status(200).json({
          success: true,
          action: "demote",
          previous_role: "support",
          new_role: "user",
          user: targetUser,
          role: null,
        });
      }

      // ========================================================
      // EXISTING STAFF ROLE
      //
      // support  -> manager
      // manager  -> subadmin
      // subadmin -> admin
      //
      // admin    -> subadmin
      // subadmin -> manager
      // manager  -> support
      // ========================================================

      if (!currentRoleRow) {
        return res.status(500).json({
          success: false,
          error: "Current admin role record not found",
        });
      }

      const { data, error } = await supabase
        .from("admin_roles")
        .update({
          role: newRole,
        })
        .eq("id", currentRoleRow.id)
        .select(`
          id,
          user_id,
          role,
          created_at
        `)
        .single();

      if (error) {
        console.error(
          `[Admin Role] ${currentRole} -> ${newRole}:`,
          error
        );

        return res.status(400).json({
          success: false,
          error: error.message,
        });
      }

      return res.status(200).json({
        success: true,
        action,
        previous_role: currentRole,
        new_role: newRole,
        user: targetUser,
        role: data,
      });

    } catch (err) {
      console.error(
        "[Admin Role] /admin/roles/change:",
        err
      );

      return res.status(500).json({
        success: false,
        error: "Failed to change user role",
      });
    }
  }
);
app.get(
  "/admin/recruiters",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("recruiter_profiles")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) throw error;

      res.json({
        success: true,
        recruiters: data || [],
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.patch(
  "/admin/recruiters/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("recruiter_profiles")
        .update(req.body)
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;

      res.json({
        success: true,
        recruiter: data,
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);
app.patch(
  "/admin/recruiters/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("recruiter_profiles")
        .update(req.body)
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;

      res.json({
        success: true,
        recruiter: data,
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);
app.get(
  "/admin/exams",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exams")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) throw error;

      res.json({
        success: true,
        exams: data || [],
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.get(
  "/admin/exams/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exams")
        .select("*")
        .eq("id", req.params.id)
        .single();

      if (error) throw error;

      res.json({
        success: true,
        exam: data,
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.post(
  "/admin/exams",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exams")
        .insert(req.body)
        .select()
        .single();

      if (error) throw error;

      res.status(201).json({
        success: true,
        exam: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.patch(
  "/admin/exams/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exams")
        .update(req.body)
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;

      res.json({
        success: true,
        exam: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.post(
  "/admin/exams",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exams")
        .insert(req.body)
        .select()
        .single();

      if (error) throw error;

      res.status(201).json({
        success: true,
        exam: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);
app.patch(
  "/admin/exams/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exams")
        .update(req.body)
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;

      res.json({
        success: true,
        exam: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);
app.get(
  "/admin/exams/:examId/papers",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exam_papers")
        .select("*")
        .eq("exam_id", req.params.examId)
        .order("paper_date", { ascending: true });

      if (error) throw error;

      res.json({
        success: true,
        papers: data || [],
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.post(
  "/admin/exams/:examId/papers",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { paper_date, paper_name, total_marks } = req.body;

      const { data, error } = await supabase
        .from("exam_papers")
        .insert({
          exam_id: req.params.examId,
          paper_date,
          paper_name,
          total_marks,
        })
        .select()
        .single();

      if (error) throw error;

      res.status(201).json({
        success: true,
        paper: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.patch(
  "/admin/exam-papers/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exam_papers")
        .update(req.body)
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;

      res.json({
        success: true,
        paper: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.post(
  "/admin/exams/:examId/papers",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { paper_date, paper_name, total_marks } = req.body;

      const { data, error } = await supabase
        .from("exam_papers")
        .insert({
          exam_id: req.params.examId,
          paper_date,
          paper_name,
          total_marks,
        })
        .select()
        .single();

      if (error) throw error;

      res.status(201).json({
        success: true,
        paper: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.patch(
  "/admin/exam-papers/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("exam_papers")
        .update(req.body)
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;

      res.json({
        success: true,
        paper: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);
app.get(
  "/admin/change-requests",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("drive_change_requests")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) throw error;

      res.json({
        success: true,
        requests: data || [],
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  }
);

app.patch(
  "/admin/change-requests/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { status, review_message } = req.body;

      const { data, error } = await supabase
        .from("drive_change_requests")
        .update({
          status,
          review_message,
          reviewed_by: req.user.id,
          reviewed_at: new Date().toISOString(),
        })
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;

      res.json({
        success: true,
        request: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);
app.patch(
  "/admin/change-requests/:id",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin"]),
  async (req, res) => {
    try {
      const { status, review_message } = req.body;

      const { data, error } = await supabase
        .from("drive_change_requests")
        .update({
          status,
          review_message,
          reviewed_by: req.user.id,
          reviewed_at: new Date().toISOString(),
        })
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;

      res.json({
        success: true,
        request: data,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  }
);
// ======================================================
// GET EXAM RESULT BY ROLL NUMBER
//
// Reads directly from exam_results.
// No PDF download.
// No PDF extraction.
// ======================================================

app.get(
  "/exam/:examId/result/:rollNumber",

  async (req, res) => {
    try {
      const {
        examId,
        rollNumber,
      } = req.params;

      // ==================================================
      // VALIDATE EXAM ID
      // ==================================================

      if (!isUUID(examId)) {
        return res.status(400).json({
          success: false,
          error: "Invalid exam ID",
        });
      }

      // ==================================================
      // VALIDATE ROLL NUMBER
      // ==================================================

      const searchRoll =
        decodeURIComponent(
          rollNumber
        )
          .trim()
          .toUpperCase();

      if (!searchRoll) {
        return res.status(400).json({
          success: false,
          error:
            "Roll number is required",
        });
      }

      // ==================================================
      // GET RESULT
      // ==================================================

      const {
        data: result,
        error,
      } =
        await supabaseAdmin
          .from("exam_results")
          .select(`
            exam_id,
            roll_number,
            marks_obtained,
            total_marks,
            passing_marks,
            percentage,
            result,
            exams (
              id,
              title
            )
          `)
          .eq(
            "exam_id",
            examId
          )
          .eq(
            "roll_number",
            searchRoll
          )
          .maybeSingle();

      if (error) {
        return res.status(500).json({
          success: false,
          error:
            error.message,
        });
      }

      // ==================================================
      // RESULT NOT FOUND
      // ==================================================

      if (!result) {
        return res.status(404).json({
          success: false,
          error:
            "Result not found for this roll number",
        });
      }

      // ==================================================
      // SUCCESS
      // ==================================================

      return res.status(200).json({
        success: true,

        result: {
          exam_id:
            result.exam_id,

          exam_name:
            result.exams?.title ||
            "",

          roll_number:
            result.roll_number,

          marks_obtained:
            result.marks_obtained,

          total_marks:
            result.total_marks,

          passing_marks:
            result.passing_marks,

          percentage:
            result.percentage,

          result:
            result.result,
        },
      });

    } catch (err) {
      return res.status(500).json({
        success: false,

        error:
          err?.message ||
          "Unable to get exam result",
      });
    }
  }
);
// ======================================================
// GLOBAL ERROR HANDLER
// ======================================================

app.use(
  (err, req, res, next) => {

    console.error(
      "❌ Unhandled server error:",
      err
    );

    return res.status(500).json({
      success: false,
      error:
        "Internal server error",
    });
  }
);


// ======================================================
// START SERVER
// ======================================================

const PORT =
  process.env.PORT || 5000;

app.listen(PORT, () => {

  console.log(
    `🚀 Server running on port ${PORT}`
  );

  console.log(
    `🌐 Frontend: ${
      process.env.FRONTEND_URL || "not configured"
    }`
  );

});

