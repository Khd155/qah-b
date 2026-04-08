const express = require('express');
const db      = require('../services/db');
const auth    = require('../middleware/auth');
const wa      = require('../services/whatsapp');

const router = express.Router();

// GET /api/reports/stats
router.get('/stats', auth(), (req, res) => {
  const { role, section, id: userId } = req.user;
  const qs = req.query.section;
  let where = ''; const p = [];
  if (role === 'supervisor')                             { where = 'WHERE supervisor_id=?'; p.push(userId); }
  else if (role === 'section_manager' && section !== 'both') { where = 'WHERE section=?'; p.push(section); }
  else if (qs)                                           { where = 'WHERE section=?'; p.push(qs); }

  const s = db.prepare(`
    SELECT COUNT(*) total,
      SUM(status='pending') pending, SUM(status='in_progress') in_progress,
      SUM(status='closed') closed,  SUM(priority='urgent') urgent,
      SUM(type='complaint') complaints,
      AVG(CASE WHEN response_mins IS NOT NULL THEN response_mins END) avg_mins
    FROM reports ${where}
  `).get(...p);

  const byCategory = db.prepare(`
    SELECT category, COUNT(*) count FROM reports ${where}
    GROUP BY category ORDER BY count DESC
  `).all(...p);

  const byType = db.prepare(`
    SELECT type, COUNT(*) count FROM reports ${where}
    GROUP BY type
  `).all(...p);

  res.json({ ...s, byCategory, byType });
});

// GET /api/reports
router.get('/', auth(), (req, res) => {
  const { role, section, id: userId } = req.user;
  const { status, category, priority, type, search, section: qs, limit=100, offset=0 } = req.query;
  const where = []; const p = [];

  if (role === 'supervisor')                              { where.push('supervisor_id=?'); p.push(userId); }
  else if (role === 'section_manager' && section!=='both'){ where.push('section=?');       p.push(section); }
  else if (qs)                                            { where.push('section=?');        p.push(qs); }

  if (status)   { where.push('status=?');          p.push(status); }
  if (category) { where.push('category=?');         p.push(category); }
  if (priority) { where.push('priority=?');         p.push(priority); }
  if (type)     { where.push('type=?');             p.push(type); }
  if (search)   { where.push('description LIKE ?'); p.push('%'+search+'%'); }

  const w = where.length ? 'WHERE '+where.join(' AND ') : '';
  const reports = db.prepare(`
    SELECT r.*, c.name closed_by_name
    FROM reports r
    LEFT JOIN users c ON r.closed_by = c.id
    ${w}
    ORDER BY
      CASE WHEN r.type='complaint' AND r.status!='closed' THEN 0 ELSE 1 END,
      CASE WHEN r.priority='urgent' AND r.status!='closed' THEN 0 ELSE 1 END,
      r.created_at DESC
    LIMIT ? OFFSET ?
  `).all(...p, Number(limit), Number(offset));

  const total = db.prepare(`SELECT COUNT(*) c FROM reports ${w}`).get(...p);
  res.json({ reports, total: total.c });
});

// POST /api/reports
router.post('/', auth(), async (req, res) => {
  const { section, room, bed, category, priority, description, type } = req.body || {};
  if (!room || !category || !description)
    return res.status(400).json({ error: 'الحقول الإلزامية: room, category, description' });

  const supId = req.user.id, supName = req.user.name;
  const repSection = req.user.role === 'supervisor'
    ? (req.user.section === 'both' ? (section || 'men') : req.user.section)
    : (section || 'men');

  if (!['men','women'].includes(repSection))
    return res.status(400).json({ error: 'القسم يجب أن يكون men أو women' });

  const repType = (type === 'complaint') ? 'complaint' : 'report';

  const result = db.prepare(`
    INSERT INTO reports (section,type,supervisor_id,supervisor_name,room,bed,category,priority,description)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(repSection, repType, supId, supName, room, bed||'', category, priority||'normal', description);

  const report = db.prepare('SELECT * FROM reports WHERE id=?').get(result.lastInsertRowid);

  setImmediate(async () => {
    try {
      const sup = db.prepare('SELECT phone FROM users WHERE id=?').get(supId);
      if (sup?.phone) await wa.sendText(sup.phone, wa.msgAck(report));
      const mgrs = db.prepare(`
        SELECT id,phone FROM users WHERE active=1 AND wa_notify=1 AND phone!='' AND phone IS NOT NULL
        AND (role='general_manager' OR (role='section_manager' AND (section=? OR section='both')))
      `).all(repSection);
      const msg = wa.msgNewReport(report);
      const logS = db.prepare('INSERT INTO notifications_log(report_id,user_id,phone,status,message) VALUES(?,?,?,?,?)');
      for(const m of mgrs) {
        const r = await wa.sendText(m.phone, msg);
        logS.run(report.id, m.id, m.phone, r?'sent':'failed', msg.substring(0,200));
        await new Promise(r=>setTimeout(r,300));
      }
    } catch(e){ console.error('[notify]',e.message); }
  });

  res.status(201).json({ report, message: 'تم رفع البلاغ وإشعار الإدارة' });
});

// PATCH /api/reports/:id/status
router.patch('/:id/status', auth('section_manager'), async (req, res) => {
  const { status, note } = req.body || {};
  if (!['pending','in_progress','closed'].includes(status))
    return res.status(400).json({ error: 'الحالة غير صالحة' });

  const report = db.prepare('SELECT * FROM reports WHERE id=?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'البلاغ غير موجود' });

  if (req.user.role === 'section_manager' && req.user.section !== 'both'
      && report.section !== req.user.section)
    return res.status(403).json({ error: 'هذا البلاغ ليس من قسمك' });

  const now = new Date().toISOString();
  let closedAt = null, mins = null;
  if (status === 'closed') {
    closedAt = now;
    mins = Math.round((Date.now() - new Date(report.created_at).getTime()) / 60000);
  }

  db.prepare(`
    UPDATE reports SET status=?,updated_at=?,closed_by=?,closed_note=?,closed_at=?,response_mins=? WHERE id=?
  `).run(status, now, status==='closed'?req.user.id:report.closed_by, note||'', closedAt, mins, report.id);

  const updated = db.prepare('SELECT * FROM reports WHERE id=?').get(report.id);
  if (status === 'closed') {
    setImmediate(async ()=>{
      try {
        const sup = db.prepare('SELECT phone FROM users WHERE id=?').get(report.supervisor_id);
        if (sup?.phone) await wa.sendText(sup.phone, wa.msgClosed(updated, note));
      } catch(e){ console.error('[close notify]',e.message); }
    });
  }
  res.json({ report: updated });
});

// PATCH /api/reports/:id/assign
router.patch('/:id/assign', auth('section_manager'), (req, res) => {
  const { assigned_to } = req.body || {};
  const report = db.prepare('SELECT * FROM reports WHERE id=?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'البلاغ غير موجود' });
  db.prepare("UPDATE reports SET assigned_to=?,status='in_progress',updated_at=? WHERE id=?")
    .run(assigned_to||null, new Date().toISOString(), report.id);
  res.json({ message: 'تم التعيين' });
});

module.exports = router;
