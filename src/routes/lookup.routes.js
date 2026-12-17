import { Router } from 'express';
import { Class, Result, serialize, serializeMany, Session, Subject, Term } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { logActivity } from '../utils/activity.js';

const router = Router();

const models = {
  classes: Class,
  subjects: Subject,
  sessions: Session,
  terms: Term
};

function crudRoutes(table, column, label) {
  router.get(`/${table}`, authenticate, requireRole('admin'), async (_req, res, next) => {
    try {
      if (table === 'subjects') {
        const subjectOrder = [
          'Mathematics',
          'English Language',
          'Intermediate Science',
          'Social and Citizenship Education',
          'Business Studies',
          'Agricultural Science',
          'Digital Technology',
          'Physical and Health Education',
          'Home Economics',
        ];
        const subjects = await models[table].find();
        const ordered = subjectOrder
          .map((name) => subjects.find((item) => item.subject_name === name))
          .filter(Boolean);
        const remaining = subjects.filter((item) => !subjectOrder.includes(item.subject_name));
        return res.json(serializeMany([...ordered, ...remaining]));
      }

      // Terms: is_current term first, then alphabetical. Sessions: newest first.
      const sort = table === 'sessions'
        ? { session_name: -1 }
        : table === 'terms'
          ? { is_current: -1, term_name: 1 }
          : { [column]: 1 };
      res.json(serializeMany(await models[table].find().sort(sort)));
    } catch (error) {
      next(error);
    }
  });

  router.post(`/${table}`, authenticate, requireRole('admin'), async (req, res, next) => {
    try {
      const value = req.body[column];
      const payload = { [column]: table === 'subjects' && typeof value === 'string' ? value.trim() : value };
      if (table === 'subjects') {
        if (typeof value !== 'string' || !value.trim()) {
          return res.status(400).json({ message: 'Subject name is required' });
        }
        const duplicate = await Subject.findOne({
          subject_name: value.trim(),
          _id: { $ne: req.params.id }
        }).select('_id').lean();
        if (duplicate) {
          return res.status(409).json({ message: 'A subject with this name already exists' });
        }
      }
      if (table === 'sessions') payload.is_current = Boolean(req.body.is_current);
      if (table === 'subjects') {
        const levels = req.body.class_levels || ['junior'];
        if (!Array.isArray(levels) || !levels.length || levels.some((level) => !['junior', 'senior'].includes(level))) {
          return res.status(400).json({ message: 'Select at least one valid subject class level' });
        }
        payload.class_levels = [...new Set(levels)];
      }
      const result = await models[table].create(payload);
      await logActivity('Admin', `Created ${label}: ${value}`);
      res.status(201).json(serialize(result));
    } catch (error) {
      next(error);
    }
  });

  router.put(`/${table}/:id`, authenticate, requireRole('admin'), async (req, res, next) => {
    try {
      const value = req.body[column];
      const payload = { [column]: value };
      if (table === 'subjects' && req.body.class_levels !== undefined) {
        const levels = req.body.class_levels;
        if (!Array.isArray(levels) || !levels.length || levels.some((level) => !['junior', 'senior'].includes(level))) {
          return res.status(400).json({ message: 'Select at least one valid subject class level' });
        }
        payload.class_levels = [...new Set(levels)];
      }
      if (table === 'sessions') {
        payload.is_current = Boolean(req.body.is_current);
      }
      const result = await models[table].findByIdAndUpdate(req.params.id, payload, {
        new: true,
        runValidators: true
      });
      if (!result) {
        return res.status(404).json({ message: `${label} not found` });
      }
      await logActivity('Admin', `Updated ${label}: ${payload[column]}`);
      res.json({ message: `${label} updated` });
    } catch (error) {
      next(error);
    }
  });

  router.delete(`/${table}/:id`, authenticate, requireRole('admin'), async (req, res, next) => {
    try {
      if (table === 'subjects' && await Result.exists({ subject_id: req.params.id })) {
        return res.status(409).json({
          message: 'This subject has saved student results. Edit its name instead to preserve those results.'
        });
      }
      await models[table].findByIdAndDelete(req.params.id);
      await logActivity('Admin', `Deleted ${label}`);
      res.json({ message: `${label} deleted` });
    } catch (error) {
      next(error);
    }
  });
}

crudRoutes('classes', 'class_name', 'class');
crudRoutes('subjects', 'subject_name', 'subject');
crudRoutes('sessions', 'session_name', 'session');
crudRoutes('terms', 'term_name', 'term');

export default router;
