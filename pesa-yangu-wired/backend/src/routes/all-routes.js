// ── This file is split by comment headers; each section is its own module ──
// The developer should split these into individual files in src/routes/
// OR use the single-file loader at the bottom of this file.
"use strict";

const express = require("express");
const multer  = require("multer");
const { z }   = require("zod");
const Anthropic = require("@anthropic-ai/sdk");
const { query, withTransaction } = require("../models/db");
const { requirePro } = require("../middleware/auth");
const { getRates }   = require("../services/fx");
const logger = require("../services/logger");
// 5 MB cap — CSV files never need more; protects against DoS via large uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["text/csv", "text/plain", "application/vnd.ms-excel", "application/octet-stream"];
    if (!allowed.includes(file.mimetype) && !file.originalname.toLowerCase().endsWith(".csv")) {
      return cb(Object.assign(new Error("Only CSV files are allowed"), { status: 400 }));
    }
    cb(null, true);
  },
});

// 8 MB cap for repayment proof/statement uploads (PDF/CSV/images) — larger than
// the CSV-only `upload` above since bank-issued PDF statements run bigger.
const uploadStatement = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["application/pdf", "text/csv", "text/plain", "application/vnd.ms-excel", "application/octet-stream", "image/jpeg", "image/png"];
    const name = file.originalname.toLowerCase();
    if (!allowed.includes(file.mimetype) && !/\.(pdf|csv|jpg|jpeg|png)$/.test(name)) {
      return cb(Object.assign(new Error("Only PDF, CSV, JPG, or PNG files are allowed"), { status: 400 }));
    }
    cb(null, true);
  },
});

// ══════════════════════════════════════════════════════════════════════════════
// CATEGORIES
// ══════════════════════════════════════════════════════════════════════════════
const categoryRouter = express.Router();

categoryRouter.get("/", async (req,res,next)=>{
  try {
    // account_allocated_kes is a plain stored column now (not computed from
    // transfer history) — SELECT * already returns it, no extra query needed.
    const {rows}=await query("SELECT * FROM categories WHERE user_id=$1 ORDER BY type,sort_order",[req.dataOwnerId]);
    res.json({categories:rows});
  } catch(e){next(e);}
});

// PATCH /categories/:id/allocate — set how much of an account's balance (or,
// for a sub-category, how much of its parent's own allocation) is notionally
// earmarked for this category. Pure label — no money moves, no transaction
// is created. Enforces that a category's allocation never exceeds its pool:
// a top-level linked category's pool is its account's real balance; a
// sub-category's pool is its parent's account_allocated_kes.
categoryRouter.patch("/:id/allocate", async (req,res,next)=>{
  try {
    const { amount_kes } = z.object({ amount_kes: z.number().min(0).max(1e12) }).parse(req.body);

    const category = await withTransaction(async (client) => {
      const {rows:cr} = await client.query("SELECT * FROM categories WHERE id=$1 AND user_id=$2",[req.params.id, req.dataOwnerId]);
      if(!cr.length) throw Object.assign(new Error("Category not found"),{status:404});
      const cat = cr[0];

      // Lock the pool (the linked wallet, or the parent category) so a
      // second, near-simultaneous allocation against the same pool waits
      // for this one to commit and re-reads the now-current siblings sum —
      // without this, two sibling categories could each read the same
      // stale sum, both pass the pool check, and together exceed it.
      let pool, siblingsSum;
      if (cat.linked_wallet_id) {
        const {rows:wr} = await client.query("SELECT balance FROM wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[cat.linked_wallet_id, req.dataOwnerId]);
        if(!wr.length) throw Object.assign(new Error("Linked account not found"),{status:400});
        pool = parseFloat(wr[0].balance);
        const {rows:sibs} = await client.query(
          "SELECT COALESCE(SUM(account_allocated_kes),0) AS s FROM categories WHERE user_id=$1 AND linked_wallet_id=$2 AND id<>$3",
          [req.dataOwnerId, cat.linked_wallet_id, cat.id]
        );
        siblingsSum = parseFloat(sibs[0].s);
      } else if (cat.parent_id) {
        const {rows:pr} = await client.query("SELECT account_allocated_kes FROM categories WHERE id=$1 AND user_id=$2 FOR UPDATE",[cat.parent_id, req.dataOwnerId]);
        if(!pr.length) throw Object.assign(new Error("Parent category not found"),{status:400});
        pool = parseFloat(pr[0].account_allocated_kes);
        const {rows:sibs} = await client.query(
          "SELECT COALESCE(SUM(account_allocated_kes),0) AS s FROM categories WHERE user_id=$1 AND parent_id=$2 AND id<>$3",
          [req.dataOwnerId, cat.parent_id, cat.id]
        );
        siblingsSum = parseFloat(sibs[0].s);
      } else {
        throw Object.assign(new Error("This category isn't linked to an account, directly or through a parent"),{status:400});
      }

      if (siblingsSum + amount_kes > pool + 0.01) {
        throw Object.assign(new Error(`Only ${(pool - siblingsSum).toFixed(2)} available to allocate here`),{status:400});
      }

      // Can't shrink below what's already committed to this category's own
      // children — e.g. Housing can't drop to 25 while Nanny Wages + Food
      // Ingredients already add up to 30 of it.
      const {rows:childSum} = await client.query(
        "SELECT COALESCE(SUM(account_allocated_kes),0) AS s FROM categories WHERE user_id=$1 AND parent_id=$2",
        [req.dataOwnerId, cat.id]
      );
      const childrenTotal = parseFloat(childSum[0].s);
      if (childrenTotal > amount_kes + 0.01) {
        throw Object.assign(new Error(`Its sub-categories already use ${childrenTotal.toFixed(2)} — reduce or reassign them first`),{status:400});
      }

      const {rows} = await client.query("UPDATE categories SET account_allocated_kes=$1 WHERE id=$2 AND user_id=$3 RETURNING *",[amount_kes, cat.id, req.dataOwnerId]);
      return rows[0];
    });
    res.json({category});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

// Walks parent_id ancestors of `startId` and returns true if `targetId` is among them
// (i.e. making startId's parent = targetId would create a cycle).
async function wouldCreateCycle(userId, startId, targetId) {
  if (!targetId) return false;
  if (targetId === startId) return true;
  const {rows}=await query(`
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id FROM categories WHERE id=$1 AND user_id=$2
      UNION ALL
      SELECT c.id, c.parent_id FROM categories c JOIN ancestors a ON c.id=a.parent_id
    )
    SELECT 1 FROM ancestors WHERE id=$3`, [targetId, userId, startId]);
  return rows.length>0;
}

const allocationFields = z.object({
  parent_id:         z.string().uuid().nullable().optional(),
  allocation_type:   z.enum(["fixed","percent"]).default("fixed"),
  percent_of_parent: z.number().min(0).max(100).nullable().optional(),
  spend_kind:        z.enum(["fixed","variable"]).nullable().optional(),
  linked_wallet_id:  z.string().uuid().nullable().optional(),
  windfall_percent:  z.number().min(0).max(100).nullable().optional(),
  goal_target_kes:   z.number().min(0).max(1e12).nullable().optional(),
  goal_deadline:     z.string().max(20).nullable().optional(),
}).refine(d => d.allocation_type!=="percent" || d.percent_of_parent!=null, {message:"percent_of_parent is required when allocation_type is 'percent'"});

categoryRouter.post("/", async (req,res,next)=>{
  try {
    const base=z.object({name:z.string().min(1).max(60).trim(),type:z.enum(["expense","income"]),icon:z.string().max(10).default("🏷️"),color:z.string().max(20).default("#4A90E2"),budget_kes:z.number().min(0).max(1e9).default(0),watch:z.boolean().default(false)}).parse(req.body);
    const alloc=allocationFields.parse(req.body);
    const percentOfParent = alloc.allocation_type==="percent" ? alloc.percent_of_parent : null;
    if (alloc.parent_id) {
      const {rows:pr}=await query("SELECT id FROM categories WHERE id=$1 AND user_id=$2 AND type=$3",[alloc.parent_id,req.dataOwnerId,base.type]);
      if(!pr.length) return res.status(400).json({error:"Parent category not found"});
    }
    if (alloc.linked_wallet_id) {
      const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[alloc.linked_wallet_id,req.dataOwnerId]);
      if(!wr.length) return res.status(400).json({error:"Linked wallet not found"});
    }
    const {rows}=await query(
      `INSERT INTO categories (user_id,name,type,icon,color,budget_kes,watch,parent_id,allocation_type,percent_of_parent,spend_kind,linked_wallet_id,windfall_percent,goal_target_kes,goal_deadline)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (user_id,name,type) DO UPDATE SET icon=$4,color=$5,budget_kes=$6,watch=$7,parent_id=$8,allocation_type=$9,percent_of_parent=$10,spend_kind=$11,linked_wallet_id=$12,windfall_percent=$13,goal_target_kes=$14,goal_deadline=$15 RETURNING *`,
      [req.dataOwnerId,base.name,base.type,base.icon,base.color,base.budget_kes,base.watch,alloc.parent_id||null,alloc.allocation_type,percentOfParent,alloc.spend_kind||null,alloc.linked_wallet_id||null,alloc.windfall_percent??null,alloc.goal_target_kes??null,alloc.goal_deadline||null]
    );
    res.status(201).json({category:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

categoryRouter.patch("/:id", async (req,res,next)=>{
  try {
    const allowed=["name","icon","color","budget_kes","watch","sort_order","parent_id","allocation_type","percent_of_parent","spend_kind","linked_wallet_id","windfall_percent","goal_target_kes","goal_deadline","is_active"];
    const u=Object.fromEntries(Object.entries(req.body).filter(([k])=>allowed.includes(k)));
    if(!Object.keys(u).length) return res.status(400).json({error:"No valid fields"});
    if("is_active" in u && typeof u.is_active !== "boolean") return res.status(400).json({error:"is_active must be a boolean"});
    if("allocation_type" in u && !["fixed","percent"].includes(u.allocation_type)) return res.status(400).json({error:"Invalid allocation_type"});
    if(u.allocation_type==="percent" && u.percent_of_parent==null) return res.status(400).json({error:"percent_of_parent is required when allocation_type is 'percent'"});
    if("windfall_percent" in u && u.windfall_percent!=null && (u.windfall_percent<0 || u.windfall_percent>100)) return res.status(400).json({error:"windfall_percent must be between 0 and 100"});

    const {rows:existingRows}=await query("SELECT * FROM categories WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!existingRows.length) return res.status(404).json({error:"Not found"});
    const existing = existingRows[0];

    if("parent_id" in u && u.parent_id) {
      if(await wouldCreateCycle(req.dataOwnerId, req.params.id, u.parent_id)) return res.status(400).json({error:"That would create a circular category hierarchy"});
      // POST / already enforces a new category's type matches its parent's
      // — reparenting via PATCH skipped this, letting an expense category
      // move under an income parent (or vice versa).
      const {rows:pr}=await query("SELECT type FROM categories WHERE id=$1 AND user_id=$2",[u.parent_id,req.dataOwnerId]);
      if(!pr.length) return res.status(400).json({error:"Parent category not found"});
      if(pr[0].type !== existing.type) return res.status(400).json({error:"Can't move this under a category of a different type (income/expense)"});
    }
    if("linked_wallet_id" in u && u.linked_wallet_id) {
      const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[u.linked_wallet_id,req.dataOwnerId]);
      if(!wr.length) return res.status(400).json({error:"Linked wallet not found"});
    }

    // Clearing what this category's allocation was measured against — its
    // linked account, or its parent's own allocation — leaves
    // account_allocated_kes pointing at a pool that no longer exists. Zero
    // it in the same edit instead of leaving a dangling, orphaned number.
    if (("linked_wallet_id" in u && !u.linked_wallet_id && existing.linked_wallet_id)
      || ("parent_id" in u && !u.parent_id && existing.parent_id)) {
      u.account_allocated_kes = 0;
    }

    const sets=Object.keys(u).map((k,i)=>`${k}=$${i+3}`);
    const {rows}=await query(`UPDATE categories SET ${sets.join(",")} WHERE id=$1 AND user_id=$2 RETURNING *`,[req.params.id,req.dataOwnerId,...Object.values(u)]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    res.json({category:rows[0]});
  } catch(e){next(e);}
});

categoryRouter.delete("/:id", async (req,res,next)=>{
  try {
    const {rows}=await query("SELECT is_system FROM categories WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    if(rows[0].is_system) return res.status(403).json({error:"System categories cannot be deleted"});
    const {rows:kids}=await query("SELECT COUNT(*)::int AS n FROM categories WHERE parent_id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(kids[0].n>0) return res.status(409).json({error:`Category has ${kids[0].n} sub-categor${kids[0].n===1?"y":"ies"} — reparent or delete them first`});
    // Null out category_id on transactions referencing this category
    await query("UPDATE transactions SET category_id=NULL WHERE category_id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    await query("DELETE FROM categories WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    res.json({ok:true});
  } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// BUDGETS
// ══════════════════════════════════════════════════════════════════════════════
const budgetRouter = express.Router();

// GET /budgets?year=2026&month=6
// Returns categories with actual spending for the given month.
// monthly_budgets row overrides the category's default budget_kes for that month.
budgetRouter.get("/", async (req,res,next)=>{
  try {
    const now   = new Date();
    const year  = parseInt(req.query.year  || now.getFullYear(),  10);
    const month = parseInt(req.query.month || now.getMonth() + 1, 10);
    const {rows}=await query(
      `SELECT c.*,
              COALESCE(mb.budget_kes, c.budget_kes) AS effective_budget,
              mb.budget_kes                          AS monthly_budget_kes,
              COALESCE(SUM(CASE WHEN t.type='expense' THEN t.amount_kes
                                WHEN t.type='income'  THEN t.amount_kes
                                ELSE 0 END
                           * CASE WHEN t.type='expense' THEN 1 ELSE 0 END
                         ),0)                        AS spent_kes,
              COALESCE(SUM(CASE WHEN t.type='income' THEN t.amount_kes ELSE 0 END),0) AS earned_kes
       FROM categories c
       LEFT JOIN monthly_budgets mb
              ON mb.category_id=c.id AND mb.user_id=c.user_id
             AND mb.year=$2 AND mb.month=$3
       LEFT JOIN transactions t
              ON t.category_id=c.id AND t.user_id=c.user_id
             AND t.tx_date >= make_date($2::int,$3::int,1)
             AND t.tx_date <  (make_date($2::int,$3::int,1) + INTERVAL '1 month')
             AND t.type IN ('expense','income')
       WHERE c.user_id=$1
       GROUP BY c.id, mb.budget_kes
       ORDER BY c.type, c.sort_order`,
      [req.dataOwnerId, year, month]
    );
    res.json({budgets:rows, year, month});
  } catch(e){next(e);}
});

// POST /budgets — set default (non-month-specific) budget on category
budgetRouter.post("/", async (req,res,next)=>{
  try {
    const {category_id,budget_kes}=z.object({category_id:z.string().uuid(),budget_kes:z.number().min(0)}).parse(req.body);
    const {rows}=await query("UPDATE categories SET budget_kes=$1 WHERE id=$2 AND user_id=$3 RETURNING *",[budget_kes,category_id,req.dataOwnerId]);
    if(!rows.length) return res.status(404).json({error:"Category not found"});
    res.json({category:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

// POST /budgets/monthly — upsert a budget for a specific month
budgetRouter.post("/monthly", async (req,res,next)=>{
  try {
    const {category_id,year,month,budget_kes}=z.object({
      category_id:z.string().uuid(),
      year:z.number().int().min(2000).max(2100),
      month:z.number().int().min(1).max(12),
      budget_kes:z.number().min(0),
    }).parse(req.body);
    const {rows}=await query(
      `INSERT INTO monthly_budgets (user_id,category_id,year,month,budget_kes)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (user_id,category_id,year,month)
       DO UPDATE SET budget_kes=$5, updated_at=NOW()
       RETURNING *`,
      [req.dataOwnerId,category_id,year,month,budget_kes]
    );
    res.json({budget:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

// DELETE /budgets/monthly — remove a month's override, reverting that category back to its constant default
budgetRouter.delete("/monthly", async (req,res,next)=>{
  try {
    const {category_id,year,month}=z.object({
      category_id:z.string().uuid(),
      year:z.number().int().min(2000).max(2100),
      month:z.number().int().min(1).max(12),
    }).parse({
      category_id: req.query.category_id,
      year: parseInt(req.query.year,10),
      month: parseInt(req.query.month,10),
    });
    await query("DELETE FROM monthly_budgets WHERE user_id=$1 AND category_id=$2 AND year=$3 AND month=$4",[req.dataOwnerId,category_id,year,month]);
    res.json({ok:true});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

// GET /budgets/trend?months=6 — last N months: total budgeted vs total spent per month
budgetRouter.get("/trend", async (req,res,next)=>{
  try {
    const n = Math.min(parseInt(req.query.months||"6",10), 24);
    const {rows}=await query(
      `WITH months AS (
         SELECT generate_series(
           date_trunc('month', CURRENT_DATE) - ((${n}-1) * INTERVAL '1 month'),
           date_trunc('month', CURRENT_DATE),
           INTERVAL '1 month'
         ) AS m
       )
       SELECT
         EXTRACT(YEAR  FROM mo.m)::int AS year,
         EXTRACT(MONTH FROM mo.m)::int AS month,
         TO_CHAR(mo.m,'Mon YYYY')      AS label,
         COALESCE(SUM(COALESCE(mb.budget_kes, c.budget_kes)),0)::numeric(15,2) AS total_budget,
         COALESCE(SUM(CASE WHEN t.type='expense' THEN t.amount_kes ELSE 0 END),0)::numeric(15,2) AS total_spent,
         COALESCE(SUM(CASE WHEN t.type='income'  THEN t.amount_kes ELSE 0 END),0)::numeric(15,2) AS total_earned
       FROM months mo
       CROSS JOIN (SELECT id, budget_kes FROM categories WHERE user_id=$1) c
       LEFT JOIN monthly_budgets mb
              ON mb.category_id=c.id AND mb.user_id=$1
             AND mb.year =EXTRACT(YEAR  FROM mo.m)
             AND mb.month=EXTRACT(MONTH FROM mo.m)
       LEFT JOIN transactions t
              ON t.category_id=c.id AND t.user_id=$1
             AND t.tx_date >= mo.m AND t.tx_date < mo.m + INTERVAL '1 month'
             AND t.type IN ('expense','income')
       GROUP BY mo.m
       ORDER BY mo.m`,
      [req.dataOwnerId]
    );
    res.json({trend:rows});
  } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// INCOME PLANS  — monthly Gross Income input for percentage-based budgeting.
// A month with no row carries forward the most recent prior month's value.
// ══════════════════════════════════════════════════════════════════════════════
const incomePlanRouter = express.Router();

incomePlanRouter.get("/", async (req,res,next)=>{
  try {
    const now = new Date();
    const year  = parseInt(req.query.year)  || now.getFullYear();
    const month = parseInt(req.query.month) || now.getMonth()+1;
    const {rows}=await query(
      `SELECT * FROM income_plans WHERE user_id=$1 AND (year,month) <= ($2,$3) ORDER BY year DESC, month DESC LIMIT 1`,
      [req.dataOwnerId, year, month]
    );
    if(!rows.length) return res.json({income:null});
    const row = rows[0];
    res.json({income:{...row, is_carried_forward: row.year!==year || row.month!==month}});
  } catch(e){next(e);}
});

incomePlanRouter.post("/", async (req,res,next)=>{
  try {
    const d=z.object({year:z.number().int(),month:z.number().int().min(1).max(12),gross_income_kes:z.number().min(0).max(1e9)}).parse(req.body);
    const {rows}=await query(
      `INSERT INTO income_plans (user_id,year,month,gross_income_kes) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id,year,month) DO UPDATE SET gross_income_kes=$4,updated_at=NOW() RETURNING *`,
      [req.dataOwnerId,d.year,d.month,d.gross_income_kes]
    );
    res.status(201).json({income:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// GOALS
// ══════════════════════════════════════════════════════════════════════════════
const goalRouter = express.Router();

goalRouter.get("/", async (req,res,next)=>{
  try {
    // LEFT JOIN — a goal with no receiving account set yet must still show
    // up (it did not before, since an INNER JOIN silently dropped it).
    const {rows:goals}=await query("SELECT g.*,w.name AS wallet_name,w.currency AS wallet_currency FROM goals g LEFT JOIN wallets w ON w.id=g.wallet_id WHERE g.user_id=$1 ORDER BY g.created_at",[req.dataOwnerId]);
    if (goals.length) {
      const {rows:allContribs}=await query(
        "SELECT * FROM goal_contributions WHERE goal_id = ANY($1) ORDER BY contributed_date DESC, created_at DESC",
        [goals.map(g=>g.id)]
      );
      const byGoal={};
      allContribs.forEach(c=>{ (byGoal[c.goal_id]=byGoal[c.goal_id]||[]).push(c); });
      goals.forEach(g=>{ g.contributions = byGoal[g.id]||[]; });
    }
    res.json({goals});
  } catch(e){next(e);}
});

goalRouter.post("/", async (req,res,next)=>{
  try {
    const d=z.object({
      wallet_id:  z.string().uuid().optional(),
      name:       z.string().min(1).max(100).trim(),
      icon:       z.string().max(10).default("🎯"),
      color:      z.string().max(20).default("#00D4AA"),
      target_kes: z.number().positive().max(1e9),
      saved_kes:  z.number().min(0).max(1e9).default(0),
      deadline:   z.string().max(20).optional(),
    }).parse(req.body);
    // Opening balance is bookkeeping only — it represents money the user
    // says is *already sitting* in the receiving account, so no wallet
    // balance changes and no transaction is created (there's nothing to
    // move). This used to silently debit the receiving wallet itself,
    // which made that portion of "saved" not correspond to any real
    // balance anywhere — the same bug as funding a goal used to have.
    const {rows}=await query(
      "INSERT INTO goals (user_id,wallet_id,name,icon,color,target_kes,saved_kes,deadline) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
      [req.dataOwnerId,d.wallet_id||null,d.name,d.icon,d.color,d.target_kes,d.saved_kes,d.deadline||null]
    );
    res.status(201).json({goal:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

goalRouter.post("/:id/fund", async (req,res,next)=>{
  try {
    const d=z.object({
      amount:           z.number().positive(),
      wallet_id:        z.string().uuid().optional(), // source (from) account — kept for back-compat with older clients
      from_wallet_id:   z.string().uuid().optional(),
      contributed_date: z.string().optional(),
      note:             z.string().max(500).optional(),
    }).parse(req.body);
    const fromWalletId = d.from_wallet_id || d.wallet_id;
    if(!fromWalletId) return res.status(400).json({error:"No source account specified"});

    const {rows:gr}=await query("SELECT * FROM goals WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!gr.length) return res.status(404).json({error:"Goal not found"});
    const g=gr[0];
    if(!g.wallet_id) return res.status(400).json({error:"This goal has no receiving account yet — edit the goal to set one"});
    if(g.wallet_id === fromWalletId) return res.status(400).json({error:"Source and receiving account can't be the same"});

    const toAdd=Math.min(d.amount,parseFloat(g.target_kes)-parseFloat(g.saved_kes));
    if(toAdd<=0) return res.status(400).json({error:"Goal already reached"});

    const result=await withTransaction(async(client)=>{
      // Guard against accidental double-submission (double-tap, or a retry
      // after a slow request) creating two contributions for one real
      // top-up. The advisory lock serializes two truly-simultaneous
      // requests for the same goal+wallet+amount so the second always sees
      // the first's committed row instead of both passing the check at once.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`goalfund:${g.id}:${fromWalletId}:${toAdd}`]);
      const {rows:dupe}=await client.query(
        "SELECT id FROM goal_contributions WHERE goal_id=$1 AND from_wallet_id=$2 AND amount_kes=$3 AND created_at > NOW() - INTERVAL '10 seconds'",
        [g.id,fromWalletId,toAdd]
      );
      if(dupe.length) throw Object.assign(new Error("This looks like a duplicate of a contribution you just made — check the goal's history before submitting again."),{status:409});

      const {rows:wr}=await client.query("SELECT balance FROM wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[fromWalletId,req.dataOwnerId]);
      if(!wr.length) throw Object.assign(new Error("Source account not found"),{status:404});
      if(parseFloat(wr[0].balance)<toAdd) throw Object.assign(new Error("Insufficient balance in selected account"),{status:400});

      await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[toAdd,fromWalletId]);
      await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[toAdd,g.wallet_id]);

      const {rows:cRows}=await client.query(
        "INSERT INTO goal_contributions (goal_id,user_id,from_wallet_id,to_wallet_id,amount_kes,contributed_date,note) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
        [g.id,req.dataOwnerId,fromWalletId,g.wallet_id,toAdd,d.contributed_date||new Date(),d.note||null]
      );
      const contribution=cRows[0];

      const pairId=require("crypto").randomUUID();
      const noteText=d.note||`Goal: ${g.name}`;
      const contribDate=d.contributed_date||new Date();
      const {rows:txRows}=await client.query(
        `INSERT INTO transactions (user_id,wallet_id,type,amount_kes,note,tx_date,transfer_pair_id,goal_contribution_id)
         VALUES ($1,$2,'transfer_out',$3,$4,$5,$6,$7),($1,$8,'transfer_in',$3,$4,$5,$6,$7) RETURNING *`,
        [req.dataOwnerId,fromWalletId,toAdd,noteText,contribDate,pairId,contribution.id,g.wallet_id]
      );

      const {rows:gRows}=await client.query(
        "UPDATE goals SET saved_kes=saved_kes+$1,is_achieved=(saved_kes+$1>=target_kes) WHERE id=$2 RETURNING *",
        [toAdd,g.id]
      );
      return { goal:gRows[0], contribution, transactions:txRows };
    });
    res.json(result);
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

goalRouter.patch("/:id/contributions/:cid", async (req,res,next)=>{
  try {
    const {rows:cr}=await query(
      "SELECT c.* FROM goal_contributions c JOIN goals g ON g.id=c.goal_id WHERE c.id=$1 AND c.goal_id=$2 AND g.user_id=$3",
      [req.params.cid, req.params.id, req.dataOwnerId]
    );
    if(!cr.length) return res.status(404).json({error:"Contribution not found"});
    const old=cr[0];
    const d=z.object({
      amount:           z.number().positive().optional(),
      from_wallet_id:   z.string().uuid().optional(),
      contributed_date: z.string().optional(),
      note:             z.string().nullable().optional(),
    }).parse(req.body);

    const newAmount = d.amount ?? parseFloat(old.amount_kes);
    const newFromWallet = d.from_wallet_id ?? old.from_wallet_id;
    const newDate = d.contributed_date ?? old.contributed_date;
    const newNote = Object.prototype.hasOwnProperty.call(d,"note") ? d.note : old.note;
    const toWallet = old.to_wallet_id;
    if (newFromWallet === toWallet) return res.status(400).json({error:"Source and receiving account can't be the same"});

    const result = await withTransaction(async(client)=>{
      // Reverse the old effect first
      if(old.from_wallet_id) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[parseFloat(old.amount_kes),old.from_wallet_id]);
      if(old.to_wallet_id)   await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[parseFloat(old.amount_kes),old.to_wallet_id]);

      const {rows:wr}=await client.query("SELECT balance FROM wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[newFromWallet,req.dataOwnerId]);
      if(!wr.length) throw Object.assign(new Error("Source account not found"),{status:404});
      if(parseFloat(wr[0].balance)<newAmount) throw Object.assign(new Error("Insufficient balance in selected account"),{status:400});

      await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[newAmount,newFromWallet]);
      if(toWallet) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[newAmount,toWallet]);

      const {rows:cRows}=await client.query(
        "UPDATE goal_contributions SET from_wallet_id=$1,amount_kes=$2,contributed_date=$3,note=$4 WHERE id=$5 RETURNING *",
        [newFromWallet,newAmount,newDate,newNote,old.id]
      );
      await client.query(
        `UPDATE transactions SET
           wallet_id = CASE WHEN type='transfer_out' THEN $1 ELSE wallet_id END,
           amount_kes = $2, note = $3, tx_date = $4
         WHERE goal_contribution_id=$5`,
        [newFromWallet,newAmount,newNote||`Goal contribution`,newDate,old.id]
      );
      const savedDelta = newAmount - parseFloat(old.amount_kes);
      const {rows:gRows}=await client.query(
        "UPDATE goals SET saved_kes=GREATEST(0,saved_kes+$1), is_achieved=(GREATEST(0,saved_kes+$1)>=target_kes) WHERE id=$2 RETURNING *",
        [savedDelta, req.params.id]
      );
      return { goal:gRows[0], contribution:cRows[0] };
    });
    res.json(result);
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

goalRouter.delete("/:id/contributions/:cid", async (req,res,next)=>{
  try {
    const {rows}=await query(
      "SELECT c.* FROM goal_contributions c JOIN goals g ON g.id=c.goal_id WHERE c.id=$1 AND c.goal_id=$2 AND g.user_id=$3",
      [req.params.cid, req.params.id, req.dataOwnerId]
    );
    if(!rows.length) return res.status(404).json({error:"Contribution not found"});
    const c=rows[0];
    await withTransaction(async(client)=>{
      if(c.from_wallet_id) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[parseFloat(c.amount_kes),c.from_wallet_id]);
      if(c.to_wallet_id)   await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[parseFloat(c.amount_kes),c.to_wallet_id]);
      await client.query(
        "UPDATE goals SET saved_kes=GREATEST(0,saved_kes-$1), is_achieved=(GREATEST(0,saved_kes-$1)>=target_kes) WHERE id=$2",
        [parseFloat(c.amount_kes), req.params.id]
      );
      await client.query("DELETE FROM goal_contributions WHERE id=$1",[c.id]); // CASCADE removes the linked transactions
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

goalRouter.patch("/:id", async (req,res,next)=>{
  try {
    const d=z.object({
      name:       z.string().min(1).optional(),
      icon:       z.string().optional(),
      color:      z.string().optional(),
      target_kes: z.number().positive().optional(),
      saved_kes:  z.number().min(0).max(1e9).optional(),
      deadline:   z.string().nullable().optional(),
      wallet_id:  z.string().uuid().optional(),
    }).parse(req.body);
    const { rows:gr } = await query("SELECT * FROM goals WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!gr.length) return res.status(404).json({error:"Not found"});
    const allowed=["name","icon","color","target_kes","saved_kes","deadline","wallet_id"];
    const updates=Object.fromEntries(Object.entries(d).filter(([k,v])=>v!==undefined&&allowed.includes(k)));
    if(!Object.keys(updates).length) return res.status(400).json({error:"No valid fields"});
    // saved_kes here is a direct correction, same "bookkeeping only" rule as
    // the opening balance at creation (see POST /) — it does not move any
    // wallet money or create a transaction/contribution row. It exists for
    // exactly the case where money that should count toward this goal is
    // already sitting in the receiving account (e.g. income paid straight
    // into it) rather than having arrived via a transfer from elsewhere, so
    // POST /:id/fund's wallet-to-wallet model can't represent it.
    if ("saved_kes" in updates) {
      const newTarget = updates.target_kes ?? parseFloat(gr[0].target_kes);
      updates.is_achieved = updates.saved_kes >= newTarget;
    }
    const sets=Object.keys(updates).map((k,i)=>`${k}=$${i+3}`);
    const {rows}=await query(`UPDATE goals SET ${sets.join(",")} WHERE id=$1 AND user_id=$2 RETURNING *`,[req.params.id,req.dataOwnerId,...Object.values(updates)]);
    res.json({goal:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

goalRouter.delete("/:id", async (req,res,next)=>{
  try {
    const {rows}=await query("SELECT * FROM goals WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    const g=rows[0];
    // Reverse every real contribution back to the wallet it actually came
    // from (mirrors how deleting a loan/investment reverses its history) —
    // NOT a lump refund into g.wallet_id, since contributions can each have
    // a different source account.
    const {rows:contribs}=await query("SELECT * FROM goal_contributions WHERE goal_id=$1",[g.id]);
    await withTransaction(async(client)=>{
      for (const c of contribs) {
        if(c.from_wallet_id) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[parseFloat(c.amount_kes),c.from_wallet_id]);
        if(c.to_wallet_id)   await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[parseFloat(c.amount_kes),c.to_wallet_id]);
      }
      await client.query("DELETE FROM goal_contributions WHERE goal_id=$1",[g.id]); // CASCADE removes linked transactions
      await client.query("DELETE FROM goals WHERE id=$1",[g.id]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// INVESTMENTS
// ══════════════════════════════════════════════════════════════════════════════
const investmentRouter = express.Router();

investmentRouter.get("/", async (req,res,next)=>{
  try {
    const {rows:invs}=await query("SELECT * FROM investments WHERE user_id=$1 ORDER BY created_at",[req.dataOwnerId]);
    if(invs.length) {
      const {rows:allReturns}=await query(
        "SELECT * FROM investment_returns WHERE investment_id = ANY($1) ORDER BY return_date DESC",
        [invs.map(i=>i.id)]
      );
      const returnsByInv={};
      allReturns.forEach(r=>{ (returnsByInv[r.investment_id]=returnsByInv[r.investment_id]||[]).push(r); });
      invs.forEach(inv=>{ inv.returns = returnsByInv[inv.id]||[]; });
    }
    res.json({investments:invs});
  } catch(e){next(e);}
});

investmentRouter.post("/", async (req,res,next)=>{
  try {
    const d=z.object({wallet_id:z.string().uuid(),name:z.string().min(1).max(100).trim(),ticker:z.string().max(20).optional(),type:z.string().max(50).default("Stock"),currency:z.string().length(3).default("KES"),units:z.number().positive().max(1e9),buy_price_kes:z.number().positive().max(1e12),current_price_kes:z.number().positive().max(1e12).optional(),category_id:z.string().uuid().optional()}).parse(req.body);
    const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[d.wallet_id,req.dataOwnerId]);
    if(!wr.length) return res.status(400).json({error:"Wallet not found"});
    // Returns are income, so a linked category must be one of the user's
    // own INCOME categories (e.g. "Safaricom Dividends"), not an expense one.
    const categoryId = await resolveIncomeCategoryLink(req.dataOwnerId, d.category_id);
    const {rows}=await query("INSERT INTO investments (user_id,wallet_id,name,ticker,type,currency,units,buy_price_kes,current_price_kes,category_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",
      [req.dataOwnerId,d.wallet_id,d.name,d.ticker||null,d.type,d.currency,d.units,d.buy_price_kes,d.current_price_kes||d.buy_price_kes,categoryId]);
    res.status(201).json({investment:{...rows[0],returns:[]}});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

investmentRouter.patch("/:id", async (req,res,next)=>{
  try {
    const d=z.object({
      name:              z.string().min(1).optional(),
      ticker:            z.string().nullable().optional(),
      type:              z.string().optional(),
      currency:          z.string().length(3).optional(),
      units:             z.number().positive().optional(),
      buy_price_kes:     z.number().positive().optional(),
      current_price_kes: z.number().positive().optional(),
      wallet_id:         z.string().uuid().optional(),
      category_id:       z.string().uuid().nullable().optional(),
    }).parse(req.body);
    const allowed=["name","ticker","type","currency","units","buy_price_kes","current_price_kes","wallet_id","category_id"];
    const updates=Object.fromEntries(Object.entries(d).filter(([k,v])=>v!==undefined&&allowed.includes(k)));
    if(!Object.keys(updates).length) return res.status(400).json({error:"No valid fields"});
    if(updates.wallet_id) {
      const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[updates.wallet_id,req.dataOwnerId]);
      if(!wr.length) return res.status(400).json({error:"Wallet not found"});
    }
    if (updates.category_id) updates.category_id = await resolveIncomeCategoryLink(req.dataOwnerId, updates.category_id);
    const sets=Object.keys(updates).map((k,i)=>`${k}=$${i+3}`);
    const {rows}=await query(`UPDATE investments SET ${sets.join(",")} WHERE id=$1 AND user_id=$2 RETURNING *`,[req.params.id,req.dataOwnerId,...Object.values(updates)]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    res.json({investment:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

investmentRouter.delete("/:id/returns/:rid", async (req,res,next)=>{
  try {
    const {rows}=await query(
      "SELECT r.*,i.user_id FROM investment_returns r JOIN investments i ON i.id=r.investment_id WHERE r.id=$1 AND i.id=$2 AND i.user_id=$3",
      [req.params.rid,req.params.id,req.dataOwnerId]
    );
    if(!rows.length) return res.status(404).json({error:"Return not found"});
    const r=rows[0];
    await withTransaction(async(client)=>{
      // Reverse wallet credit
      if(r.wallet_id) await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[parseFloat(r.amount_kes),r.wallet_id]);
      await client.query("DELETE FROM investment_returns WHERE id=$1",[r.id]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

investmentRouter.delete("/:id", async (req,res,next)=>{
  try {
    const {rows}=await query("SELECT id FROM investments WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    // Reverse any return credits before deleting
    const {rows:rets}=await query("SELECT * FROM investment_returns WHERE investment_id=$1",[req.params.id]);
    await withTransaction(async(client)=>{
      for(const r of rets) {
        if(r.wallet_id) await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2 AND user_id=$3",[parseFloat(r.amount_kes),r.wallet_id,req.dataOwnerId]);
      }
      await client.query("DELETE FROM investment_returns WHERE investment_id=$1",[req.params.id]);
      await client.query("DELETE FROM investments WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

investmentRouter.post("/:id/returns", async (req,res,next)=>{
  try {
    const {rows:ir}=await query("SELECT * FROM investments WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!ir.length) return res.status(404).json({error:"Investment not found"});
    const inv=ir[0];
    const d=z.object({wallet_id:z.string().uuid(),return_type:z.enum(["interest","dividend","capital_gain","coupon","other"]),amount_kes:z.number().positive(),return_date:z.string().optional(),note:z.string().optional()}).parse(req.body);
    const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[d.wallet_id,req.dataOwnerId]);
    if(!wr.length) return res.status(400).json({error:"Wallet not found"});

    const ret=await withTransaction(async(client)=>{
      // Guard against accidental double-submission (double-tap, or a retry
      // after a slow request) creating two returns for one real payout.
      // The advisory lock serializes two truly-simultaneous requests for
      // the same investment+wallet+amount so the second always sees the
      // first's committed row instead of both passing the check at once.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`invret:${inv.id}:${d.wallet_id}:${d.amount_kes}`]);
      const {rows:dupe}=await client.query(
        "SELECT id FROM investment_returns WHERE investment_id=$1 AND wallet_id=$2 AND amount_kes=$3 AND created_at > NOW() - INTERVAL '10 seconds'",
        [inv.id,d.wallet_id,d.amount_kes]
      );
      if(dupe.length) throw Object.assign(new Error("This looks like a duplicate of a return you just recorded — check the return list before submitting again."),{status:409});

      const {rows}=await client.query("INSERT INTO investment_returns (investment_id,user_id,wallet_id,return_type,amount_kes,return_date,note) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
        [inv.id,req.dataOwnerId,d.wallet_id,d.return_type,d.amount_kes,d.return_date||new Date(),d.note||null]);
      await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2 AND user_id=$3",[d.amount_kes,d.wallet_id,req.dataOwnerId]);
      // Use the investment's own linked category if it has one (e.g. a
      // "Safaricom Dividends" category on that specific holding), so
      // different investments' returns don't all pile into one bucket per
      // return type ("Dividend", "Interest", ...).
      let categoryId = inv.category_id;
      if (!categoryId) {
        const catMap={interest:"Interest",dividend:"Dividend",capital_gain:"Investment Return",coupon:"Interest",other:"Other Income"};
        const {rows:cats}=await client.query("SELECT id FROM categories WHERE user_id=$1 AND name=$2 AND type='income' LIMIT 1",[req.dataOwnerId,catMap[d.return_type]||"Investment Return"]);
        categoryId = cats[0]?.id||null;
      }
      const {rows:txRows}=await client.query("INSERT INTO transactions (user_id,wallet_id,category_id,type,amount_kes,merchant,note,tx_date,investment_return_id) VALUES ($1,$2,$3,'income',$4,$5,$6,$7,$8) RETURNING *",
        [req.dataOwnerId,d.wallet_id,categoryId,d.amount_kes,inv.name,d.note||null,d.return_date||new Date(),rows[0].id]);
      return {...rows[0], transaction: txRows[0]};
    });
    res.status(201).json({return:ret});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// LOANS
// ══════════════════════════════════════════════════════════════════════════════
const loanRouter = express.Router();

loanRouter.get("/", async (req,res,next)=>{
  try {
    const {rows:loans}=await query("SELECT * FROM loans WHERE user_id=$1 ORDER BY created_at",[req.dataOwnerId]);
    if(loans.length) {
      const {rows:allRepayments}=await query(
        "SELECT r.*,array_agg(a.filename) FILTER(WHERE a.id IS NOT NULL) AS attachments FROM loan_repayments r LEFT JOIN loan_attachments a ON a.repayment_id=r.id WHERE r.loan_id = ANY($1) GROUP BY r.id ORDER BY r.payment_date DESC",
        [loans.map(l=>l.id)]
      );
      const repaymentsByLoan={};
      allRepayments.forEach(r=>{ (repaymentsByLoan[r.loan_id]=repaymentsByLoan[r.loan_id]||[]).push(r); });
      loans.forEach(l=>{ l.repayments = repaymentsByLoan[l.id]||[]; });

      const {rows:allAccruals}=await query(
        "SELECT * FROM loan_interest_accruals WHERE loan_id = ANY($1) ORDER BY period DESC",
        [loans.map(l=>l.id)]
      );
      const accrualsByLoan={};
      allAccruals.forEach(a=>{ (accrualsByLoan[a.loan_id]=accrualsByLoan[a.loan_id]||[]).push(a); });
      loans.forEach(l=>{ l.interest_accruals = accrualsByLoan[l.id]||[]; });
    }
    res.json({loans});
  } catch(e){next(e);}
});

// A category linked here must be one of the user's own EXPENSE categories —
// repayments are money leaving the account, matching what every other
// expense entry point (Add Transaction, etc.) requires.
async function resolveExpenseCategoryLink(userId, categoryId) {
  if (!categoryId) return null;
  const {rows} = await query("SELECT id FROM categories WHERE id=$1 AND user_id=$2 AND type='expense'", [categoryId, userId]);
  if (!rows.length) throw Object.assign(new Error("Category not found"), {status:400});
  return categoryId;
}
async function resolveIncomeCategoryLink(userId, categoryId) {
  if (!categoryId) return null;
  const {rows} = await query("SELECT id FROM categories WHERE id=$1 AND user_id=$2 AND type='income'", [categoryId, userId]);
  if (!rows.length) throw Object.assign(new Error("Category not found"), {status:400});
  return categoryId;
}

loanRouter.post("/", async (req,res,next)=>{
  try {
    const d=z.object({
      name:z.string().min(1).max(100).trim(), lender:z.string().max(100).optional(), currency:z.string().length(3).default("KES"),
      principal_kes:z.number().positive().max(1e12), remaining_kes:z.number().min(0).max(1e12).optional(),
      interest_rate:z.number().min(0).max(100).default(0),
      interest_type:z.enum(["simple","compound"]).default("compound"),
      term_months:z.number().int().min(1).max(600).optional(),
      monthly_payment_kes:z.number().min(0).max(1e12).default(0), next_due_date:z.string().max(20).optional(), note:z.string().max(500).optional(),
      category_id:z.string().uuid().optional(), loan_date:z.string().max(20).optional(),
    }).parse(req.body);
    // Simple interest: fix total = principal × (1 + rate/100) at creation time
    const defaultRemaining = d.interest_type === "simple"
      ? d.principal_kes * (1 + d.interest_rate / 100)
      : d.principal_kes;
    const remaining_kes = d.remaining_kes ?? defaultRemaining;
    const categoryId = await resolveExpenseCategoryLink(req.dataOwnerId, d.category_id);
    const {rows}=await query(
      "INSERT INTO loans (user_id,name,lender,currency,principal_kes,remaining_kes,interest_rate,interest_type,term_months,monthly_payment_kes,next_due_date,note,category_id,loan_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,COALESCE($14,CURRENT_DATE)) RETURNING *",
      [req.dataOwnerId,d.name,d.lender||null,d.currency,d.principal_kes,remaining_kes,d.interest_rate,d.interest_type,d.term_months||null,d.monthly_payment_kes,d.next_due_date||null,d.note||null,categoryId,d.loan_date||null]);
    res.status(201).json({loan:{...rows[0],repayments:[]}});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

loanRouter.post("/:id/repayments/parse", uploadStatement.single("file"), async (req,res,next)=>{
  try {
    const {rows:lr}=await query("SELECT id FROM loans WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!lr.length) return res.status(404).json({error:"Loan not found"});
    if(!req.file) return res.status(400).json({error:"No file uploaded"});
    const { extractRepaymentFromFile } = require("../lib/parseStatement");
    const fields = await extractRepaymentFromFile(req.file);
    res.json(fields);
  } catch(e){next(e);}
});

loanRouter.post("/:id/repayments", uploadStatement.array("files",5), async (req,res,next)=>{
  try {
    const {rows:lr}=await query("SELECT * FROM loans WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!lr.length) return res.status(404).json({error:"Loan not found"});
    const loan=lr[0];
    const d=z.object({wallet_id:z.string().uuid(),total_kes:z.number().positive(),principal_kes:z.number().min(0).default(0),interest_kes:z.number().min(0).default(0),payment_date:z.string().optional(),note:z.string().optional()}).parse({
      ...req.body, total_kes:parseFloat(req.body.total_kes), principal_kes:parseFloat(req.body.principal_kes||0), interest_kes:parseFloat(req.body.interest_kes||0)
    });

    // For a compound loan only principal_kes reduces remaining_kes (see
    // `reduction` below) — if principal+interest doesn't add up to the
    // total paid, the wallet gets debited the full total but the loan
    // balance silently doesn't reflect it. Simple loans reduce by
    // total_kes regardless of the split, so this doesn't apply to them.
    if (loan.interest_type === "compound" && Math.abs((d.principal_kes + d.interest_kes) - d.total_kes) > 0.01) {
      return res.status(400).json({error:"Principal + interest must add up to the total amount paid"});
    }

    const {repayment:rep, transaction:tx, excessKes}=await withTransaction(async(client)=>{
      // Guard against accidental double-submission (double-tap, or a retry
      // after a slow attachment upload) creating two repayments for one
      // real payment. The advisory lock serializes two truly-simultaneous
      // requests for the same loan+wallet+amount so the second always sees
      // the first's committed row instead of both passing the check at once.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`loanrepay:${loan.id}:${d.wallet_id}:${d.total_kes}`]);
      const {rows:dupe}=await client.query(
        "SELECT id FROM loan_repayments WHERE loan_id=$1 AND wallet_id=$2 AND total_kes=$3 AND created_at > NOW() - INTERVAL '10 seconds'",
        [loan.id,d.wallet_id,d.total_kes]
      );
      if(dupe.length) throw Object.assign(new Error("This looks like a duplicate of a repayment you just recorded — check your repayment list before submitting again."),{status:409});

      const {rows:wr}=await client.query("SELECT balance FROM wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[d.wallet_id,req.dataOwnerId]);
      if(!wr.length) throw Object.assign(new Error("Wallet not found"),{status:404});
      if(parseFloat(wr[0].balance)<d.total_kes) throw Object.assign(new Error("Insufficient balance in selected account"),{status:400});
      await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2 AND user_id=$3",[d.total_kes,d.wallet_id,req.dataOwnerId]);
      // Simple interest: reduce remaining by total paid (interest baked in at creation)
      // Compound: reduce remaining by principal portion only
      const reduction = loan.interest_type === "simple" ? d.total_kes : d.principal_kes;
      const {rows:loanLock}=await client.query("SELECT remaining_kes FROM loans WHERE id=$1 FOR UPDATE",[loan.id]);
      const remainingBefore = parseFloat(loanLock[0].remaining_kes);
      const newRemaining = Math.max(0, remainingBefore - reduction);
      // A repayment can exceed what's actually owed (last payment rounds
      // up, or a mistaken over-entry) — the loan balance still just clamps
      // to 0, but the excess used to be silently swallowed with no trace.
      const excessKes = reduction > remainingBefore ? +(reduction - remainingBefore).toFixed(2) : 0;
      await client.query("UPDATE loans SET remaining_kes=$1,is_settled=($1::numeric<=0) WHERE id=$2",[newRemaining,loan.id]);
      const {rows}=await client.query("INSERT INTO loan_repayments (loan_id,user_id,wallet_id,total_kes,principal_kes,interest_kes,payment_date,note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
        [loan.id,req.dataOwnerId,d.wallet_id,d.total_kes,d.principal_kes,d.interest_kes,d.payment_date||new Date(),d.note||null]);
      // Use the loan's own linked category if it has one (e.g. a "HELB Loan"
      // category set on the HELB loan itself), so repayments for different
      // loans don't all pile into one generic "Loan Repayment" bucket.
      let categoryId = loan.category_id;
      if (!categoryId) {
        const {rows:cats}=await client.query("SELECT id FROM categories WHERE user_id=$1 AND name='Loan Repayment' AND type='expense' LIMIT 1",[req.dataOwnerId]);
        categoryId = cats[0]?.id||null;
      }
      const {rows:txRows}=await client.query("INSERT INTO transactions (user_id,wallet_id,category_id,type,amount_kes,merchant,note,tx_date,loan_id,principal_paid,interest_paid,loan_repayment_id) VALUES ($1,$2,$3,'expense',$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
        [req.dataOwnerId,d.wallet_id,categoryId,d.total_kes,loan.lender||loan.name,d.note||null,d.payment_date||new Date(),loan.id,d.principal_kes,d.interest_kes,rows[0].id]);
      return { repayment:rows[0], transaction:txRows[0], excessKes };
    });
    res.status(201).json({repayment:rep, transaction:tx, excess_kes: excessKes || undefined});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

loanRouter.patch("/:id", async (req,res,next)=>{
  try {
    const d=z.object({
      name:                z.string().min(1).max(100).optional(),
      lender:              z.string().max(100).nullable().optional(),
      currency:            z.string().length(3).optional(),
      principal_kes:       z.number().positive().optional(),
      remaining_kes:       z.number().min(0).optional(),
      interest_rate:       z.number().min(0).max(100).optional(),
      interest_type:       z.enum(["simple","compound"]).optional(),
      term_months:         z.number().int().min(1).max(600).nullable().optional(),
      monthly_payment_kes: z.number().min(0).optional(),
      next_due_date:       z.string().max(20).nullable().optional(),
      note:                z.string().max(500).nullable().optional(),
      category_id:         z.string().uuid().nullable().optional(),
      loan_date:           z.string().max(20).optional(),
    }).parse(req.body);
    const allowed=["name","lender","currency","principal_kes","remaining_kes","interest_rate","interest_type","term_months","monthly_payment_kes","next_due_date","note","category_id","loan_date"];
    const updates=Object.fromEntries(Object.entries(d).filter(([k,v])=>v!==undefined&&allowed.includes(k)));
    if(!Object.keys(updates).length) return res.status(400).json({error:"No valid fields"});
    if (updates.category_id) updates.category_id = await resolveExpenseCategoryLink(req.dataOwnerId, updates.category_id);
    const sets=Object.keys(updates).map((k,i)=>`${k}=$${i+3}`);
    const {rows}=await query(`UPDATE loans SET ${sets.join(",")} WHERE id=$1 AND user_id=$2 RETURNING *`,[req.params.id,req.dataOwnerId,...Object.values(updates)]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    res.json({loan:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

loanRouter.patch("/:id/repayments/:rid", async (req,res,next)=>{
  try {
    const d=z.object({
      wallet_id:    z.string().uuid().optional(),
      total_kes:    z.number().positive().optional(),
      principal_kes:z.number().min(0).optional(),
      interest_kes: z.number().min(0).optional(),
      payment_date: z.string().optional(),
      note:         z.string().nullable().optional(),
    }).parse(req.body);

    if (d.wallet_id) {
      const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[d.wallet_id,req.dataOwnerId]);
      if(!wr.length) return res.status(400).json({error:"Wallet not found"});
    }

    const repayment = await withTransaction(async(client)=>{
      // Lock the repayment row so a second, near-simultaneous edit of the
      // SAME repayment (double-tap, or a retry) waits for this one to
      // commit and then reverses against the row's now-current state,
      // instead of both reading the same pre-edit snapshot and each
      // reversing the original amount — which would double-credit the
      // wallet and loan balance.
      const {rows:rr}=await client.query(
        "SELECT r.*,l.user_id,l.interest_type FROM loan_repayments r JOIN loans l ON l.id=r.loan_id WHERE r.id=$1 AND l.id=$2 AND l.user_id=$3 FOR UPDATE OF r",
        [req.params.rid,req.params.id,req.dataOwnerId]
      );
      if(!rr.length) throw Object.assign(new Error("Repayment not found"),{status:404});
      const old=rr[0];

      const newTotal    = d.total_kes     ?? parseFloat(old.total_kes);
      const newPrincipal= d.principal_kes ?? parseFloat(old.principal_kes);
      const newInterest = d.interest_kes  ?? parseFloat(old.interest_kes);
      const newWallet   = d.wallet_id     ?? old.wallet_id;
      const newDate     = d.payment_date  ?? old.payment_date;
      const newNote     = Object.prototype.hasOwnProperty.call(d,"note") ? d.note : old.note;
      const isSimple    = old.interest_type === "simple";

      // Reverse old wallet debit and loan remaining effect
      await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2 AND user_id=$3",[parseFloat(old.total_kes),old.wallet_id,req.dataOwnerId]);
      const oldReduction = isSimple ? parseFloat(old.total_kes) : parseFloat(old.principal_kes);
      await client.query("UPDATE loans SET remaining_kes=remaining_kes+$1 WHERE id=$2",[oldReduction,req.params.id]);

      // Apply new
      await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2 AND user_id=$3",[newTotal,newWallet,req.dataOwnerId]);
      const newReduction = isSimple ? newTotal : newPrincipal;
      await client.query(
        "UPDATE loans SET remaining_kes=GREATEST(0,remaining_kes-$1),is_settled=(remaining_kes-$1<=0) WHERE id=$2",
        [newReduction,req.params.id]
      );

      const {rows}=await client.query(
        `UPDATE loan_repayments SET wallet_id=$1,total_kes=$2,principal_kes=$3,interest_kes=$4,payment_date=$5,note=$6 WHERE id=$7 RETURNING *`,
        [newWallet,newTotal,newPrincipal,newInterest,newDate,newNote,req.params.rid]
      );
      // Keep the ledger entry this repayment created in sync — without this,
      // Records would keep showing the old amount/wallet/date forever.
      await client.query(
        `UPDATE transactions SET wallet_id=$1,amount_kes=$2,note=$3,tx_date=$4,principal_paid=$5,interest_paid=$6 WHERE loan_repayment_id=$7`,
        [newWallet,newTotal,newNote,newDate,newPrincipal,newInterest,req.params.rid]
      );
      return rows[0];
    });
    res.json({repayment});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

loanRouter.delete("/:id/repayments/:rid", async (req,res,next)=>{
  try {
    const {rows}=await query(
      "SELECT r.*,l.user_id,l.interest_type FROM loan_repayments r JOIN loans l ON l.id=r.loan_id WHERE r.id=$1 AND l.id=$2 AND l.user_id=$3",
      [req.params.rid,req.params.id,req.dataOwnerId]
    );
    if(!rows.length) return res.status(404).json({error:"Repayment not found"});
    const r=rows[0];
    await withTransaction(async(client)=>{
      // Reverse wallet deduction
      if(r.wallet_id) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[parseFloat(r.total_kes),r.wallet_id]);
      // Restore loan remaining — simple loans track total, compound loans track principal
      const restore = r.interest_type === "simple" ? parseFloat(r.total_kes) : parseFloat(r.principal_kes);
      await client.query("UPDATE loans SET remaining_kes=remaining_kes+$1,is_settled=(remaining_kes+$1<=0) WHERE id=$2",[restore,req.params.id]);
      // CASCADE (migration 028) removes the linked transaction along with the repayment
      await client.query("DELETE FROM loan_repayments WHERE id=$1",[r.id]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

loanRouter.delete("/:id", async (req,res,next)=>{
  try {
    const {rows}=await query("SELECT * FROM loans WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    await withTransaction(async(client)=>{
      // Reverse all repayment deductions from wallets
      const {rows:reps}=await client.query("SELECT * FROM loan_repayments WHERE loan_id=$1",[req.params.id]);
      for(const r of reps) {
        if(r.wallet_id) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[parseFloat(r.total_kes),r.wallet_id]);
      }
      await client.query("DELETE FROM loan_repayments WHERE loan_id=$1",[req.params.id]);
      await client.query("DELETE FROM loans WHERE id=$1",[req.params.id]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// LOANS GIVEN — money the user lends OUT to someone else (a receivable, not
// an expense). Mirrors the LOANS router above but every money movement runs
// in the opposite direction: giving the loan debits a wallet, a repayment
// credits one. Both legs post as transfer_out/transfer_in (never
// 'expense'/'income') — the same bucket already used for wallet-to-wallet
// transfers and goal contributions, both excluded from expense/income
// reports — so wallet balances stay exactly right without ever touching a
// budget category. Handing cash to someone isn't a cost, and getting your
// own money back isn't new income.
// ══════════════════════════════════════════════════════════════════════════════
const loanGivenRouter = express.Router();

loanGivenRouter.get("/", async (req,res,next)=>{
  try {
    const {rows:loans}=await query("SELECT * FROM loans_given WHERE user_id=$1 ORDER BY created_at",[req.dataOwnerId]);
    if(loans.length) {
      const {rows:allRepayments}=await query(
        "SELECT * FROM loan_given_repayments WHERE loan_given_id = ANY($1) ORDER BY payment_date DESC, created_at DESC",
        [loans.map(l=>l.id)]
      );
      const repaymentsByLoan={};
      allRepayments.forEach(r=>{ (repaymentsByLoan[r.loan_given_id]=repaymentsByLoan[r.loan_given_id]||[]).push(r); });
      loans.forEach(l=>{ l.repayments = repaymentsByLoan[l.id]||[]; });

      const {rows:allAccruals}=await query(
        "SELECT * FROM loan_given_interest_accruals WHERE loan_given_id = ANY($1) ORDER BY period DESC",
        [loans.map(l=>l.id)]
      );
      const accrualsByLoan={};
      allAccruals.forEach(a=>{ (accrualsByLoan[a.loan_given_id]=accrualsByLoan[a.loan_given_id]||[]).push(a); });
      loans.forEach(l=>{ l.interest_accruals = accrualsByLoan[l.id]||[]; });
    }
    res.json({loansGiven:loans});
  } catch(e){next(e);}
});

loanGivenRouter.post("/", async (req,res,next)=>{
  try {
    const d=z.object({
      borrower_name:z.string().min(1).max(100).trim(), wallet_id:z.string().uuid(), currency:z.string().length(3).default("KES"),
      borrower_phone:z.string().max(30).optional(), borrower_id_number:z.string().max(50).optional(),
      principal_kes:z.number().positive().max(1e12),
      interest_rate:z.number().min(0).max(100).default(0),
      interest_type:z.enum(["simple","compound"]).default("simple"),
      term_months:z.number().int().min(1).max(600).optional(),
      due_date:z.string().max(20).optional(), note:z.string().max(500).optional(),
      loan_date:z.string().max(20).optional(),
    }).parse(req.body);

    // Same rule as the borrowed-loan's simple-interest creation: bake the
    // total owed in up front so later repayments just subtract dollar for
    // dollar (see the "simple" branch in the repayments handler below).
    // Compound loans instead grow over time via the monthly accrual
    // scheduler (loan-interest-scheduler.js), same as borrowed loans.
    const remaining_kes = d.interest_type === "simple"
      ? d.principal_kes * (1 + d.interest_rate / 100)
      : d.principal_kes;
    const loanDate = d.loan_date || new Date().toISOString().slice(0,10);

    const result = await withTransaction(async(client)=>{
      const {rows:wr}=await client.query("SELECT balance FROM wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[d.wallet_id,req.dataOwnerId]);
      if(!wr.length) throw Object.assign(new Error("Account not found"),{status:404});
      if(parseFloat(wr[0].balance) < d.principal_kes) throw Object.assign(new Error("Insufficient balance in the selected account"),{status:400});
      await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[d.principal_kes,d.wallet_id]);

      const {rows}=await client.query(
        "INSERT INTO loans_given (user_id,wallet_id,borrower_name,borrower_phone,borrower_id_number,currency,principal_kes,remaining_kes,interest_rate,interest_type,term_months,due_date,note,loan_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *",
        [req.dataOwnerId,d.wallet_id,d.borrower_name,d.borrower_phone||null,d.borrower_id_number||null,d.currency,d.principal_kes,remaining_kes,d.interest_rate,d.interest_type,d.term_months||null,d.due_date||null,d.note||null,loanDate]
      );
      const loan=rows[0];

      // Backdating the loan should backdate the disbursement transaction
      // with it, so the two stay consistent in the records/export views.
      const {rows:txRows}=await client.query(
        "INSERT INTO transactions (user_id,wallet_id,type,amount_kes,merchant,note,tx_date,loan_given_id) VALUES ($1,$2,'transfer_out',$3,$4,$5,$6,$7) RETURNING *",
        [req.dataOwnerId,d.wallet_id,d.principal_kes,d.borrower_name,d.note||`Loan given to ${d.borrower_name}`,loanDate,loan.id]
      );
      return { loan:{...loan,repayments:[]}, transaction:txRows[0] };
    });
    res.status(201).json(result);
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

loanGivenRouter.post("/:id/repayments", async (req,res,next)=>{
  try {
    const {rows:lr}=await query("SELECT * FROM loans_given WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!lr.length) return res.status(404).json({error:"Loan not found"});
    const loan=lr[0];
    const d=z.object({
      wallet_id:z.string().uuid(), total_kes:z.number().positive(),
      principal_kes:z.number().min(0).optional(), interest_kes:z.number().min(0).default(0),
      payment_date:z.string().optional(), note:z.string().optional(),
    }).parse(req.body);
    const principal_kes = d.principal_kes ?? Math.max(0, d.total_kes - d.interest_kes);
    if (loan.interest_type === "compound" && Math.abs((principal_kes + d.interest_kes) - d.total_kes) > 0.01) {
      return res.status(400).json({error:"Principal + interest must add up to the total amount received"});
    }

    const {repayment:rep, transaction:tx, excessKes}=await withTransaction(async(client)=>{
      // Same double-submission guard as the borrowed-loan and goal
      // repayment/contribution endpoints.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`loangivenrepay:${loan.id}:${d.wallet_id}:${d.total_kes}`]);
      const {rows:dupe}=await client.query(
        "SELECT id FROM loan_given_repayments WHERE loan_given_id=$1 AND wallet_id=$2 AND total_kes=$3 AND created_at > NOW() - INTERVAL '10 seconds'",
        [loan.id,d.wallet_id,d.total_kes]
      );
      if(dupe.length) throw Object.assign(new Error("This looks like a duplicate of a repayment you just recorded — check the loan's history before submitting again."),{status:409});

      const {rows:wr}=await client.query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[d.wallet_id,req.dataOwnerId]);
      if(!wr.length) throw Object.assign(new Error("Account not found"),{status:404});
      await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[d.total_kes,d.wallet_id]);

      const reduction = loan.interest_type === "simple" ? d.total_kes : principal_kes;
      const {rows:loanLock}=await client.query("SELECT remaining_kes FROM loans_given WHERE id=$1 FOR UPDATE",[loan.id]);
      const remainingBefore = parseFloat(loanLock[0].remaining_kes);
      const newRemaining = Math.max(0, remainingBefore - reduction);
      const excessKes = reduction > remainingBefore ? +(reduction - remainingBefore).toFixed(2) : 0;
      await client.query("UPDATE loans_given SET remaining_kes=$1,is_settled=($1::numeric<=0) WHERE id=$2",[newRemaining,loan.id]);

      const {rows}=await client.query(
        "INSERT INTO loan_given_repayments (loan_given_id,user_id,wallet_id,total_kes,principal_kes,interest_kes,payment_date,note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
        [loan.id,req.dataOwnerId,d.wallet_id,d.total_kes,principal_kes,d.interest_kes,d.payment_date||new Date(),d.note||null]
      );
      const {rows:txRows}=await client.query(
        "INSERT INTO transactions (user_id,wallet_id,type,amount_kes,merchant,note,tx_date,loan_given_id,principal_paid,interest_paid,loan_given_repayment_id) VALUES ($1,$2,'transfer_in',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",
        [req.dataOwnerId,d.wallet_id,d.total_kes,loan.borrower_name,d.note||`Loan repayment from ${loan.borrower_name}`,d.payment_date||new Date(),loan.id,principal_kes,d.interest_kes,rows[0].id]
      );
      return { repayment:rows[0], transaction:txRows[0], excessKes };
    });
    res.status(201).json({repayment:rep, transaction:tx, excess_kes: excessKes || undefined});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

loanGivenRouter.patch("/:id", async (req,res,next)=>{
  try {
    const {rows:gr}=await query("SELECT * FROM loans_given WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!gr.length) return res.status(404).json({error:"Not found"});
    const d=z.object({
      borrower_name:      z.string().min(1).max(100).optional(),
      borrower_phone:     z.string().max(30).nullable().optional(),
      borrower_id_number: z.string().max(50).nullable().optional(),
      currency:      z.string().length(3).optional(),
      remaining_kes: z.number().min(0).optional(),
      interest_rate: z.number().min(0).max(100).optional(),
      interest_type: z.enum(["simple","compound"]).optional(),
      term_months:   z.number().int().min(1).max(600).nullable().optional(),
      due_date:      z.string().max(20).nullable().optional(),
      note:          z.string().max(500).nullable().optional(),
      loan_date:     z.string().max(20).optional(),
    }).parse(req.body);
    const allowed=["borrower_name","borrower_phone","borrower_id_number","currency","remaining_kes","interest_rate","interest_type","term_months","due_date","note","loan_date"];
    const updates=Object.fromEntries(Object.entries(d).filter(([k,v])=>v!==undefined&&allowed.includes(k)));
    if(!Object.keys(updates).length) return res.status(400).json({error:"No valid fields"});
    // remaining_kes here is a direct bookkeeping correction — same rule as
    // goals.saved_kes (goalRouter PATCH above): it doesn't move any wallet
    // money or create a transaction, it's for fixing the tracked balance
    // itself (e.g. a repayment that happened before this feature existed).
    if ("remaining_kes" in updates) updates.is_settled = updates.remaining_kes <= 0;
    const sets=Object.keys(updates).map((k,i)=>`${k}=$${i+3}`);
    const rows = await withTransaction(async (client) => {
      const {rows}=await client.query(`UPDATE loans_given SET ${sets.join(",")} WHERE id=$1 AND user_id=$2 RETURNING *`,[req.params.id,req.dataOwnerId,...Object.values(updates)]);
      // Keep the original disbursement transaction's date in step with a
      // backdated loan_date, same reasoning as setting it at creation.
      if ("loan_date" in updates) {
        await client.query(
          "UPDATE transactions SET tx_date=$1 WHERE loan_given_id=$2 AND loan_given_repayment_id IS NULL",
          [updates.loan_date, req.params.id]
        );
      }
      return rows;
    });
    res.json({loan:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

loanGivenRouter.patch("/:id/repayments/:rid", async (req,res,next)=>{
  try {
    const d=z.object({
      wallet_id:    z.string().uuid().optional(),
      total_kes:    z.number().positive().optional(),
      principal_kes:z.number().min(0).optional(),
      interest_kes: z.number().min(0).optional(),
      payment_date: z.string().optional(),
      note:         z.string().nullable().optional(),
    }).parse(req.body);

    if (d.wallet_id) {
      const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[d.wallet_id,req.dataOwnerId]);
      if(!wr.length) return res.status(400).json({error:"Account not found"});
    }

    const repayment = await withTransaction(async(client)=>{
      // Lock the repayment row — same reasoning as the borrowed-loan version:
      // without it, two near-simultaneous edits of the same repayment could
      // both reverse the pre-edit amount and double-adjust the wallet/loan.
      const {rows:rr}=await client.query(
        "SELECT r.*,l.user_id,l.interest_type FROM loan_given_repayments r JOIN loans_given l ON l.id=r.loan_given_id WHERE r.id=$1 AND l.id=$2 AND l.user_id=$3 FOR UPDATE OF r",
        [req.params.rid,req.params.id,req.dataOwnerId]
      );
      if(!rr.length) throw Object.assign(new Error("Repayment not found"),{status:404});
      const old=rr[0];

      const newTotal    = d.total_kes     ?? parseFloat(old.total_kes);
      const newPrincipal= d.principal_kes ?? parseFloat(old.principal_kes);
      const newInterest = d.interest_kes  ?? parseFloat(old.interest_kes);
      const newWallet   = d.wallet_id     ?? old.wallet_id;
      const newDate     = d.payment_date  ?? old.payment_date;
      const newNote     = Object.prototype.hasOwnProperty.call(d,"note") ? d.note : old.note;
      const isSimple    = old.interest_type === "simple";

      // Reverse the old wallet credit and loan-remaining effect...
      await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[parseFloat(old.total_kes),old.wallet_id]);
      const oldReduction = isSimple ? parseFloat(old.total_kes) : parseFloat(old.principal_kes);
      await client.query("UPDATE loans_given SET remaining_kes=remaining_kes+$1 WHERE id=$2",[oldReduction,req.params.id]);

      // ...then apply the new one.
      await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[newTotal,newWallet]);
      const newReduction = isSimple ? newTotal : newPrincipal;
      await client.query(
        "UPDATE loans_given SET remaining_kes=GREATEST(0,remaining_kes-$1),is_settled=(remaining_kes-$1<=0) WHERE id=$2",
        [newReduction,req.params.id]
      );

      const {rows}=await client.query(
        "UPDATE loan_given_repayments SET wallet_id=$1,total_kes=$2,principal_kes=$3,interest_kes=$4,payment_date=$5,note=$6 WHERE id=$7 RETURNING *",
        [newWallet,newTotal,newPrincipal,newInterest,newDate,newNote,req.params.rid]
      );
      await client.query(
        "UPDATE transactions SET wallet_id=$1,amount_kes=$2,note=$3,tx_date=$4,principal_paid=$5,interest_paid=$6 WHERE loan_given_repayment_id=$7",
        [newWallet,newTotal,newNote,newDate,newPrincipal,newInterest,req.params.rid]
      );
      return rows[0];
    });
    res.json({repayment});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

loanGivenRouter.delete("/:id/repayments/:rid", async (req,res,next)=>{
  try {
    const {rows}=await query(
      "SELECT r.*,l.user_id,l.interest_type FROM loan_given_repayments r JOIN loans_given l ON l.id=r.loan_given_id WHERE r.id=$1 AND l.id=$2 AND l.user_id=$3",
      [req.params.rid,req.params.id,req.dataOwnerId]
    );
    if(!rows.length) return res.status(404).json({error:"Repayment not found"});
    const r=rows[0];
    await withTransaction(async(client)=>{
      // Reverse the wallet credit this repayment made...
      if(r.wallet_id) await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[parseFloat(r.total_kes),r.wallet_id]);
      const restore = r.interest_type === "simple" ? parseFloat(r.total_kes) : parseFloat(r.principal_kes);
      await client.query("UPDATE loans_given SET remaining_kes=remaining_kes+$1,is_settled=(remaining_kes+$1<=0) WHERE id=$2",[restore,req.params.id]);
      // CASCADE (migration 036) removes the linked transaction along with the repayment
      await client.query("DELETE FROM loan_given_repayments WHERE id=$1",[r.id]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

loanGivenRouter.delete("/:id", async (req,res,next)=>{
  try {
    const {rows}=await query("SELECT * FROM loans_given WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    const loan=rows[0];
    await withTransaction(async(client)=>{
      // Reverse every repayment credit first (CASCADE removes each one's transaction)...
      const {rows:reps}=await client.query("SELECT * FROM loan_given_repayments WHERE loan_given_id=$1",[req.params.id]);
      for(const r of reps) {
        if(r.wallet_id) await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2",[parseFloat(r.total_kes),r.wallet_id]);
      }
      await client.query("DELETE FROM loan_given_repayments WHERE loan_given_id=$1",[req.params.id]);
      // ...then reverse the original disbursement back into the funding
      // account and remove its ledger entry too — unlike loan_given_id's
      // ON DELETE SET NULL, it isn't cascaded, so it has to go explicitly or
      // Records would keep a dangling "loan given" line for a deleted loan.
      if (loan.wallet_id) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[parseFloat(loan.principal_kes),loan.wallet_id]);
      await client.query("DELETE FROM transactions WHERE loan_given_id=$1 AND loan_given_repayment_id IS NULL",[req.params.id]);
      await client.query("DELETE FROM loans_given WHERE id=$1",[req.params.id]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// RECURRING
// ══════════════════════════════════════════════════════════════════════════════
const recurringRouter = express.Router();

recurringRouter.get("/", async (req,res,next)=>{
  try {
    const {rows}=await query("SELECT r.*,c.name AS category_name,c.icon AS category_icon,w.name AS wallet_name FROM recurring_transactions r LEFT JOIN categories c ON c.id=r.category_id LEFT JOIN wallets w ON w.id=r.wallet_id WHERE r.user_id=$1 ORDER BY r.next_date",[req.dataOwnerId]);
    res.json({recurring:rows});
  } catch(e){next(e);}
});

recurringRouter.post("/", async (req,res,next)=>{
  try {
    const d=z.object({wallet_id:z.string().uuid(),category_id:z.string().uuid().optional(),type:z.enum(["expense","income"]),amount_kes:z.number().positive(),merchant:z.string().optional(),note:z.string().optional(),freq:z.enum(["daily","weekly","monthly","yearly"]).default("monthly"),next_date:z.string(),loan_id:z.string().uuid().optional()}).parse(req.body);
    const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[d.wallet_id,req.dataOwnerId]);
    if(!wr.length) return res.status(400).json({error:"Wallet not found"});
    if(d.category_id) {
      const {rows:cr}=await query("SELECT id FROM categories WHERE id=$1 AND user_id=$2",[d.category_id,req.dataOwnerId]);
      if(!cr.length) return res.status(400).json({error:"Category not found"});
    }
    if(d.loan_id) {
      const {rows:lr}=await query("SELECT id FROM loans WHERE id=$1 AND user_id=$2",[d.loan_id,req.dataOwnerId]);
      if(!lr.length) return res.status(400).json({error:"Loan not found"});
    }
    const {rows}=await query("INSERT INTO recurring_transactions (user_id,wallet_id,category_id,type,amount_kes,merchant,note,freq,next_date,loan_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",
      [req.dataOwnerId,d.wallet_id,d.category_id||null,d.type,d.amount_kes,d.merchant||null,d.note||null,d.freq,d.next_date,d.loan_id||null]);
    res.status(201).json({recurring:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

recurringRouter.patch("/:id/toggle", async (req,res,next)=>{
  try {
    const {rows}=await query("UPDATE recurring_transactions SET is_active=NOT is_active WHERE id=$1 AND user_id=$2 RETURNING *",[req.params.id,req.dataOwnerId]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    res.json({recurring:rows[0]});
  } catch(e){next(e);}
});

recurringRouter.delete("/:id", async (req,res,next)=>{
  try { await query("DELETE FROM recurring_transactions WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]); res.json({ok:true}); } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// FX RATES
// ══════════════════════════════════════════════════════════════════════════════
const fxRouter = express.Router();
fxRouter.get("/", async (req,res,next)=>{
  try { const rates=await getRates(); res.json({rates,base:"KES",ts:new Date().toISOString()}); } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// AI ADVICE
// ══════════════════════════════════════════════════════════════════════════════
const aiRouter  = express.Router();
const CLAUDE_MODEL = "claude-haiku-4-5-20251001"; // swap models by changing this one line

// Only genuine auth/permission failures — NOT 400 (that's also "bad request",
// e.g. a malformed prompt, which needs its own real error message surfaced,
// not a misleading "check your API key").
function isAiAuthError(e) {
  return e?.status===401 || e?.status===403 || /api[_ ]?key[_ ]?invalid|permission_denied|unauthenticated/i.test(e?.message||"");
}

// Claude occasionally comes back 529 "Overloaded" at busy times — transient,
// not a real failure. One short retry clears most of these rather than
// failing the user's message outright.
function isAiOverloadedError(e) {
  return e?.status===529 || e?.status===429 || /overloaded/i.test(e?.message||"");
}
async function createMessageWithRetry(aiClient, params) {
  try {
    return await aiClient.messages.create(params);
  } catch(e) {
    if (!isAiOverloadedError(e)) throw e;
    await new Promise(r=>setTimeout(r,1200));
    return aiClient.messages.create(params);
  }
}

const aiContextSchema = z.object({
  baseCurrency:   z.string().length(3).default("KES"),
  totalBalance:   z.number().optional(),
  totalIncome:    z.number().optional(),
  totalExpenses:  z.number().optional(),
  topCategories:  z.array(z.object({ name:z.string().max(60), spent:z.number(), budget:z.number() })).max(20).optional(),
  goals:          z.array(z.object({ name:z.string().max(100), saved:z.number(), target:z.number() })).max(20).optional(),
  loans:          z.array(z.object({ name:z.string().max(100), remaining:z.number(), rate:z.number() })).max(20).optional(),
  watchedAlerts:  z.array(z.string().max(60)).max(10).optional(),
});

aiRouter.post("/advice", async (req,res,next)=>{
  try {
    if(!process.env.ANTHROPIC_API_KEY){
      return res.status(503).json({error:"AI advisor is not configured. Please contact support."});
    }
    // Validate and sanitize context — reject arbitrary keys/values
    const context = aiContextSchema.parse(req.body.context ?? req.body);
    const aiClient = new Anthropic({apiKey:process.env.ANTHROPIC_API_KEY});
    const msg = await createMessageWithRetry(aiClient, {
      model: CLAUDE_MODEL, max_tokens: 1000,
      messages: [{ role:"user", content:`You are a sharp, warm personal finance advisor for a user in Kenya managing finances in ${context.baseCurrency}. Based on their data below, give 5 specific, numbered, actionable insights covering: spending vs budget, watched categories, goals progress, loan strategy, and one forward-looking prediction. Be direct and data-led. Data: ${JSON.stringify(context)}` }],
    });
    res.json({advice:msg.content[0]?.text||""});
  } catch(e){
    if(e instanceof z.ZodError) return res.status(400).json({error:"Invalid context: "+e.errors[0].message});
    if(isAiAuthError(e)){
      logger.error({msg:"AI advisor auth error", detail:e.message});
      return res.status(503).json({error:"AI advisor is not configured correctly. Check the API key."});
    }
    next(e);
  }
});

// ── Chat (multi-turn, saved) ────────────────────────────────────────────────
// Separate from the one-shot /advice above: a user can hold several named
// conversations, each with its own message history, so follow-up questions
// have context and past chats can be reopened later.

const aiMsgSchema = z.object({
  content: z.string().trim().min(1).max(4000),
  context: aiContextSchema.optional(),
});

const MAX_HISTORY_MESSAGES = 30; // messages sent to Claude per turn — caps token/cost growth on long chats

async function loadOwnedConversation(userId, conversationId) {
  const { rows } = await query("SELECT * FROM ai_conversations WHERE id=$1 AND user_id=$2", [conversationId, userId]);
  return rows[0] || null;
}

aiRouter.get("/conversations", async (req,res,next)=>{
  try {
    const { rows: convos } = await query(
      "SELECT * FROM ai_conversations WHERE user_id=$1 ORDER BY updated_at DESC",
      [req.user.id]
    );
    if (convos.length) {
      const { rows: lastMsgs } = await query(
        `SELECT DISTINCT ON (conversation_id) conversation_id, content
         FROM ai_messages WHERE conversation_id = ANY($1)
         ORDER BY conversation_id, created_at DESC`,
        [convos.map(c=>c.id)]
      );
      const lastById = Object.fromEntries(lastMsgs.map(m=>[m.conversation_id, m.content]));
      convos.forEach(c => { c.last_message = lastById[c.id] || null; });
    }
    res.json({ conversations: convos });
  } catch(e){ next(e); }
});

aiRouter.post("/conversations", async (req,res,next)=>{
  try {
    const title = (req.body?.title || "New chat").toString().slice(0,100);
    const { rows } = await query(
      "INSERT INTO ai_conversations (user_id, title) VALUES ($1,$2) RETURNING *",
      [req.user.id, title]
    );
    res.status(201).json({ conversation: rows[0] });
  } catch(e){ next(e); }
});

aiRouter.get("/conversations/:id", async (req,res,next)=>{
  try {
    const convo = await loadOwnedConversation(req.user.id, req.params.id);
    if(!convo) return res.status(404).json({error:"Conversation not found"});
    const { rows: messages } = await query(
      "SELECT id, role, content, created_at FROM ai_messages WHERE conversation_id=$1 ORDER BY created_at ASC",
      [convo.id]
    );
    res.json({ conversation: convo, messages });
  } catch(e){ next(e); }
});

aiRouter.patch("/conversations/:id", async (req,res,next)=>{
  try {
    const convo = await loadOwnedConversation(req.user.id, req.params.id);
    if(!convo) return res.status(404).json({error:"Conversation not found"});
    const title = (req.body?.title || "").toString().trim().slice(0,100);
    if(!title) return res.status(400).json({error:"Title cannot be empty"});
    const { rows } = await query(
      "UPDATE ai_conversations SET title=$1, updated_at=NOW() WHERE id=$2 RETURNING *",
      [title, convo.id]
    );
    res.json({ conversation: rows[0] });
  } catch(e){ next(e); }
});

aiRouter.delete("/conversations/:id", async (req,res,next)=>{
  try {
    const convo = await loadOwnedConversation(req.user.id, req.params.id);
    if(!convo) return res.status(404).json({error:"Conversation not found"});
    await query("DELETE FROM ai_conversations WHERE id=$1", [convo.id]);
    res.json({ ok:true });
  } catch(e){ next(e); }
});

aiRouter.post("/conversations/:id/messages", async (req,res,next)=>{
  try {
    if(!process.env.ANTHROPIC_API_KEY){
      return res.status(503).json({error:"AI advisor is not configured. Please contact support."});
    }
    const convo = await loadOwnedConversation(req.user.id, req.params.id);
    if(!convo) return res.status(404).json({error:"Conversation not found"});
    const { content, context } = aiMsgSchema.parse(req.body);

    const userMsg = (await query(
      "INSERT INTO ai_messages (conversation_id, role, content) VALUES ($1,'user',$2) RETURNING *",
      [convo.id, content]
    )).rows[0];

    const { rows: history } = await query(
      `SELECT role, content FROM ai_messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT $2`,
      [convo.id, MAX_HISTORY_MESSAGES]
    );
    history.reverse(); // back to chronological order

    const baseCurrency = context?.baseCurrency || "KES";
    const systemPrompt = `You are a sharp, warm personal finance advisor for a user in Kenya managing finances in ${baseCurrency}, chatting inside their finance app. Answer their questions directly and specifically, using the financial snapshot below when relevant — don't repeat it back verbatim, just use it to ground your answer. Keep replies conversational and reasonably concise unless they ask for detail. Snapshot: ${JSON.stringify(context || {})}`;

    const aiClient = new Anthropic({apiKey:process.env.ANTHROPIC_API_KEY});
    const msg = await createMessageWithRetry(aiClient, {
      model: CLAUDE_MODEL, max_tokens: 1000,
      system: systemPrompt,
      messages: history.map(m=>({ role:m.role, content:m.content })),
    });
    const replyText = msg.content[0]?.text || "";

    const assistantMsg = (await query(
      "INSERT INTO ai_messages (conversation_id, role, content) VALUES ($1,'assistant',$2) RETURNING *",
      [convo.id, replyText]
    )).rows[0];

    let updatedConvo = convo;
    if (convo.title === "New chat") {
      const autoTitle = content.slice(0,60) + (content.length>60?"…":"");
      updatedConvo = (await query(
        "UPDATE ai_conversations SET title=$1, updated_at=NOW() WHERE id=$2 RETURNING *",
        [autoTitle, convo.id]
      )).rows[0];
    } else {
      updatedConvo = (await query(
        "UPDATE ai_conversations SET updated_at=NOW() WHERE id=$1 RETURNING *",
        [convo.id]
      )).rows[0];
    }

    res.status(201).json({ userMessage: userMsg, reply: assistantMsg, conversation: updatedConvo });
  } catch(e){
    if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message});
    if(isAiAuthError(e)){
      logger.error({msg:"AI advisor auth error", detail:e.message});
      return res.status(503).json({error:"AI advisor is not configured correctly. Check the API key."});
    }
    next(e);
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// BILLING
// ══════════════════════════════════════════════════════════════════════════════
const billingRouter = express.Router();

billingRouter.get("/plans", (req,res)=>{
  res.json({
    current: req.user.plan,
    plans: {
      free: { name:"Free",  price_kes:0,   features:["Unlimited accounts","Unlimited goals","Unlimited loans","Unlimited investments","CSV export/import","App sharing"] },
      pro:  { name:"Pro ✦", price_kes:499, features:["Unlimited everything","Multi-currency","Reconciliation","AI advisor","Priority support"] },
    },
  });
});

billingRouter.post("/subscribe", async (req,res,next)=>{
  try {
    // TODO: integrate M-Pesa Daraja or Stripe
    // For now, directly upgrade the user (replace with real payment flow)
    const {provider="mpesa"}=req.body;
    await query("UPDATE users SET plan='pro', plan_expires_at=NOW()+INTERVAL '30 days' WHERE id=$1",[req.user.id]);
    logger.info({msg:"User upgraded",userId:req.user.id,provider});
    res.json({ok:true,plan:"pro"});
  } catch(e){next(e);}
});

billingRouter.post("/cancel", async (req,res,next)=>{
  try {
    await query("UPDATE users SET plan='free', plan_expires_at=NULL WHERE id=$1",[req.user.id]);
    res.json({ok:true,plan:"free"});
  } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// RECONCILE
// ══════════════════════════════════════════════════════════════════════════════
const reconcileRouter = express.Router();

reconcileRouter.post("/parse", upload.single("file"), async (req,res,next)=>{
  try {
    if(!req.file) return res.status(400).json({error:"No file uploaded"});
    const {walletId}=z.object({walletId:z.string().uuid()}).parse(req.body);
    const {rows:wr}=await query("SELECT currency FROM wallets WHERE id=$1 AND user_id=$2",[walletId,req.dataOwnerId]);
    if(!wr.length) return res.status(400).json({error:"Wallet not found"});
    // Statement amounts are in the account's own currency, but amount_kes is
    // always KES internally — same conversion every other money-entry path
    // (Add Transaction, Transfer, Loan Repayment, ...) already applies.
    let rate = 1;
    if (wr[0].currency !== "KES") {
      const rates = await getRates();
      rate = rates[wr[0].currency] || 1;
    }
    const lines=req.file.buffer.toString("utf-8").trim().split("\n").filter(l=>l.trim());
    if(lines.length<2) return res.status(400).json({error:"File appears empty"});
    const hdrs=lines[0].split(",").map(h=>h.trim().toLowerCase().replace(/["']/g,""));
    const get=(v,keys)=>{for(const k of keys){const i=hdrs.indexOf(k);if(i>=0&&v[i])return v[i];}return "";};
    const parsed=lines.slice(1).map(line=>{
      const v=line.split(",").map(x=>x.trim().replace(/^"|"$/g,""));
      const date=get(v,["date","transaction date","value date","txn date"]);
      const desc=get(v,["description","narration","details","merchant","reference","particulars"]);
      const debit=parseFloat(get(v,["debit","withdrawal","dr"])||"0")||0;
      const credit=parseFloat(get(v,["credit","deposit","cr"])||"0")||0;
      const amount=(credit>0?credit:(debit>0?-debit:0))*rate;
      return {date,desc,amount};
    }).filter(r=>r.date&&r.amount!==0);

    const {rows:existing}=await query("SELECT amount_kes,tx_date FROM transactions WHERE wallet_id=$1 AND user_id=$2",[walletId,req.dataOwnerId]);
    const rows=parsed.map(row=>{
      const match=existing.find(t=>t.tx_date===row.date&&Math.abs(parseFloat(t.amount_kes)-Math.abs(row.amount))<1);
      return {...row,status:match?"matched":"unmatched"};
    });
    res.json({rows,total:rows.length,matched:rows.filter(r=>r.status==="matched").length});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

reconcileRouter.post("/confirm", async (req,res,next)=>{
  try {
    const {rows:inputRows,walletId}=z.object({
      rows: z.array(z.object({
        amount: z.number(),
        desc: z.string().max(200).optional(),
        description: z.string().max(200).optional(),
        date: z.string().max(30),
      })).max(5000),
      walletId: z.string().uuid(),
    }).parse(req.body);
    const {rows:wr}=await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[walletId,req.dataOwnerId]);
    if(!wr.length) return res.status(400).json({error:"Wallet not found"});
    const toImport=inputRows.filter(r=>r.amount!==0);
    // Single multi-row INSERT + one aggregated wallet UPDATE, instead of a
    // round trip per row (every row targets the same wallet here).
    let imported=0;
    await withTransaction(async(client)=>{
      if(toImport.length) {
        const values=[];
        const placeholders=toImport.map((row,i)=>{
          const type=row.amount>0?"income":"expense";
          const amount=Math.abs(row.amount);
          const b=i*6;
          values.push(req.dataOwnerId,walletId,type,amount,row.desc||row.description,row.date);
          return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6})`;
        });
        await client.query(
          `INSERT INTO transactions (user_id,wallet_id,type,amount_kes,merchant,tx_date) VALUES ${placeholders.join(",")}`,
          values
        );
        const totalDelta=toImport.reduce((s,row)=>s+(row.amount>0?Math.abs(row.amount):-Math.abs(row.amount)),0);
        await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2 AND user_id=$3",[totalDelta,walletId,req.dataOwnerId]);
        imported=toImport.length;
      }
    });
    res.json({ok:true,imported});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// INSURANCE POLICIES
// ══════════════════════════════════════════════════════════════════════════════
const insuranceRouter = express.Router();

const insuranceSchema = z.object({
  name:               z.string().min(1).max(200).trim(),
  provider:           z.string().max(100).default(""),
  policy_type:        z.enum(["life","education","medical","motor","property","last_expense","investment_linked"]).default("life"),
  policy_number:      z.string().max(100).optional(),
  premium_amount:     z.number().min(0).max(1e10).default(0),
  premium_frequency:  z.enum(["monthly","quarterly","annually"]).default("monthly"),
  start_date:         z.string().optional(),
  end_date:           z.string().optional(),
  sum_assured:        z.number().min(0).max(1e12).optional(),
  surrender_value:    z.number().min(0).max(1e12).optional(),
  amount_paid:        z.number().min(0).max(1e12).optional(),
  beneficiary:        z.string().max(200).optional(),
  wallet_id:          z.string().uuid().optional(),
  currency:           z.string().length(3).default("KES"),
  notes:              z.string().max(2000).optional(),
  is_active:          z.boolean().default(true),
  category_id:        z.string().uuid().nullable().optional(),
});

insuranceRouter.get("/", async (req,res,next) => {
  try {
    const {rows:policies} = await query("SELECT * FROM insurance_policies WHERE user_id=$1 ORDER BY created_at DESC", [req.dataOwnerId]);
    if (policies.length) {
      const {rows:allPayments} = await query(
        "SELECT * FROM premium_payments WHERE policy_id = ANY($1) ORDER BY payment_date DESC",
        [policies.map(p=>p.id)]
      );
      const byPolicy = {};
      allPayments.forEach(p => { (byPolicy[p.policy_id]=byPolicy[p.policy_id]||[]).push(p); });
      policies.forEach(p => { p.payments = byPolicy[p.id]||[]; });
    }
    res.json({policies});
  } catch(e){next(e);}
});

insuranceRouter.post("/", async (req,res,next) => {
  try {
    const d = insuranceSchema.parse(req.body);
    const categoryId = await resolveExpenseCategoryLink(req.dataOwnerId, d.category_id);
    const {rows} = await query(
      `INSERT INTO insurance_policies (user_id,name,provider,policy_type,policy_number,premium_amount,premium_frequency,start_date,end_date,sum_assured,surrender_value,amount_paid,beneficiary,wallet_id,currency,notes,is_active,category_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [req.dataOwnerId,d.name,d.provider,d.policy_type,d.policy_number||null,d.premium_amount,d.premium_frequency,d.start_date||null,d.end_date||null,d.sum_assured??null,d.surrender_value??null,d.amount_paid??null,d.beneficiary||null,d.wallet_id||null,d.currency,d.notes||null,d.is_active,categoryId]
    );
    res.status(201).json({policy:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

insuranceRouter.patch("/:id", async (req,res,next) => {
  try {
    const d = insuranceSchema.partial().parse(req.body);
    const allowed=["name","provider","policy_type","policy_number","premium_amount","premium_frequency","start_date","end_date","sum_assured","surrender_value","amount_paid","beneficiary","wallet_id","currency","notes","is_active","category_id"];
    const updates=Object.fromEntries(Object.entries(d).filter(([k])=>allowed.includes(k)));
    if(!Object.keys(updates).length) return res.status(400).json({error:"No valid fields"});
    if (updates.category_id) updates.category_id = await resolveExpenseCategoryLink(req.dataOwnerId, updates.category_id);

    // amount_paid is meant as a one-time "premiums paid before you started
    // tracking here" opening figure — once real payments exist in the
    // premium_payments ledger, editing it further would let it silently
    // drift out of sync with what's actually been recorded, with no trail
    // explaining the change.
    if (Object.prototype.hasOwnProperty.call(updates,"amount_paid")) {
      const {rows:existingPays} = await query("SELECT id FROM premium_payments WHERE policy_id=$1 LIMIT 1",[req.params.id]);
      if (existingPays.length) return res.status(400).json({error:"This policy already has recorded payments — amount paid is tracked from those and can no longer be edited directly."});
    }

    const sets=Object.keys(updates).map((k,i)=>`${k}=$${i+3}`);
    const {rows}=await query(
      `UPDATE insurance_policies SET ${sets.join(",")},updated_at=NOW() WHERE id=$1 AND user_id=$2 RETURNING *`,
      [req.params.id,req.dataOwnerId,...Object.values(updates)]
    );
    if(!rows.length) return res.status(404).json({error:"Not found"});
    res.json({policy:rows[0]});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

insuranceRouter.delete("/:id", async (req,res,next) => {
  try {
    const {rows}=await query("SELECT id FROM insurance_policies WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    if(!rows.length) return res.status(404).json({error:"Not found"});
    // Reverse every payment's wallet debit before deleting (mirrors investments/loans delete).
    const {rows:pays} = await query("SELECT * FROM premium_payments WHERE policy_id=$1", [req.params.id]);
    await withTransaction(async(client)=>{
      for (const p of pays) {
        if (p.wallet_id) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2 AND user_id=$3",[parseFloat(p.amount_kes), p.wallet_id, req.dataOwnerId]);
      }
      await client.query("DELETE FROM insurance_policies WHERE id=$1 AND user_id=$2",[req.params.id,req.dataOwnerId]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

insuranceRouter.post("/:id/payments", async (req,res,next) => {
  try {
    const {rows:pr} = await query("SELECT * FROM insurance_policies WHERE id=$1 AND user_id=$2",[req.params.id, req.dataOwnerId]);
    if (!pr.length) return res.status(404).json({error:"Policy not found"});
    const policy = pr[0];
    const d = z.object({
      wallet_id: z.string().uuid(), amount_kes: z.number().positive(),
      payment_date: z.string().optional(), note: z.string().optional(),
    }).parse(req.body);
    const {rows:wr} = await query("SELECT id FROM wallets WHERE id=$1 AND user_id=$2",[d.wallet_id, req.dataOwnerId]);
    if (!wr.length) return res.status(400).json({error:"Wallet not found"});

    const payment = await withTransaction(async(client)=>{
      // Guard against accidental double-submission (double-tap, or a retry
      // after a slow request) creating two payments for one real premium.
      // The advisory lock serializes two truly-simultaneous requests for
      // the same policy+wallet+amount so the second always sees the
      // first's committed row instead of both passing the check at once.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`premium:${policy.id}:${d.wallet_id}:${d.amount_kes}`]);
      const {rows:dupe} = await client.query(
        "SELECT id FROM premium_payments WHERE policy_id=$1 AND wallet_id=$2 AND amount_kes=$3 AND created_at > NOW() - INTERVAL '10 seconds'",
        [policy.id, d.wallet_id, d.amount_kes]
      );
      if (dupe.length) throw Object.assign(new Error("This looks like a duplicate of a payment you just recorded — check the payment list before submitting again."),{status:409});

      const {rows:wbal} = await client.query("SELECT balance FROM wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[d.wallet_id, req.dataOwnerId]);
      if (!wbal.length) throw Object.assign(new Error("Wallet not found"),{status:404});
      if (parseFloat(wbal[0].balance) < d.amount_kes) throw Object.assign(new Error("Insufficient balance in selected account"),{status:400});
      const {rows} = await client.query(
        "INSERT INTO premium_payments (policy_id,user_id,wallet_id,amount_kes,payment_date,note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
        [policy.id, req.dataOwnerId, d.wallet_id, d.amount_kes, d.payment_date||new Date(), d.note||null]
      );
      await client.query("UPDATE wallets SET balance=balance-$1 WHERE id=$2 AND user_id=$3",[d.amount_kes, d.wallet_id, req.dataOwnerId]);
      // Use the policy's own linked category if it has one (e.g. a "My Son's
      // Education Policy" category), so premiums for different policies
      // don't all pile into one generic "Premium" bucket.
      let categoryId = policy.category_id;
      if (!categoryId) {
        const {rows:cats} = await client.query("SELECT id FROM categories WHERE user_id=$1 AND name='Premium' AND type='expense' LIMIT 1",[req.dataOwnerId]);
        categoryId = cats[0]?.id||null;
      }
      const {rows:txRows} = await client.query(
        "INSERT INTO transactions (user_id,wallet_id,category_id,type,amount_kes,merchant,note,tx_date,premium_payment_id) VALUES ($1,$2,$3,'expense',$4,$5,$6,$7,$8) RETURNING *",
        [req.dataOwnerId, d.wallet_id, categoryId, d.amount_kes, policy.name, d.note||null, d.payment_date||new Date(), rows[0].id]
      );
      return {...rows[0], transaction: txRows[0]};
    });
    res.status(201).json({payment});
  } catch(e){if(e instanceof z.ZodError) return res.status(400).json({error:e.errors[0].message}); next(e);}
});

insuranceRouter.delete("/:id/payments/:pid", async (req,res,next) => {
  try {
    const {rows} = await query(
      "SELECT p.* FROM premium_payments p JOIN insurance_policies i ON i.id=p.policy_id WHERE p.id=$1 AND p.policy_id=$2 AND i.user_id=$3",
      [req.params.pid, req.params.id, req.dataOwnerId]
    );
    if (!rows.length) return res.status(404).json({error:"Payment not found"});
    const p = rows[0];
    await withTransaction(async(client)=>{
      if (p.wallet_id) await client.query("UPDATE wallets SET balance=balance+$1 WHERE id=$2",[parseFloat(p.amount_kes), p.wallet_id]);
      await client.query("DELETE FROM premium_payments WHERE id=$1",[p.id]);
    });
    res.json({ok:true});
  } catch(e){next(e);}
});

// ══════════════════════════════════════════════════════════════════════════════
// EXPORTS — each router exported for use in src/index.js
// ══════════════════════════════════════════════════════════════════════════════
module.exports = {
  categoryRouter,
  budgetRouter,
  incomePlanRouter,
  goalRouter,
  investmentRouter,
  loanRouter,
  loanGivenRouter,
  recurringRouter,
  fxRouter,
  aiRouter,
  billingRouter,
  reconcileRouter,
  insuranceRouter,
};
