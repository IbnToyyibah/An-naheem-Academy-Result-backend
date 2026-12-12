import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth.js';
import { Ebook, Student, Subject } from '../config/db.js';
import { uploadEbook } from '../middleware/upload.js';
import { uploadEbookToCloudinary, deleteFromCloudinary } from '../config/cloudinary.js';
import { getClassLevel } from '../utils/subject-level.js';
import mongoose from 'mongoose';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../utils/secrets.js';

const router = Router();
const validClassNames = ['JSS 1', 'JSS 2', 'JSS 3', 'SS 1', 'SS 2', 'SS 3'];

router.get('/:id/file', async (req, res, next) => {
  try {
    const claims = jwt.verify(String(req.query.token || ''), getJwtSecret());
    if (claims.purpose !== 'ebook-file' || claims.ebookId !== req.params.id) {
      return res.status(401).json({ message: 'This ebook link has expired. Reload the ebook list and try again.' });
    }
    const ebook = await Ebook.findById(req.params.id);
    if (!ebook) return res.status(404).json({ message: 'Ebook not found.' });
    if (claims.role !== 'admin' && claims.className !== ebook.class_name) {
      return res.status(403).json({ message: 'This ebook is not assigned to your class.' });
    }

    const upstream = await fetch(ebook.file_url);
    if (!upstream.ok || !upstream.body) {
      return res.status(502).json({ message: 'The ebook file could not be retrieved. Please contact the administrator.' });
    }

    const mimeTypes = {
      pdf: 'application/pdf',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg'
    };
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';
    const safeFilename = ebook.file_name.replace(/[\r\n"\\]/g, '_');
    res.setHeader('Content-Type', mimeTypes[ebook.file_format] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeFilename}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'This ebook link has expired. Reload the ebook list and try again.' });
    }
    next(error);
  }
});

router.use(authenticate);

router.get('/', async (req, res, next) => {
  try {
    const filter = {};
    if (req.user.role === 'student') {
      if (!mongoose.Types.ObjectId.isValid(req.user.studentId)) return res.status(401).json({ message: 'Invalid student account.' });
      const student = await Student.findById(req.user.studentId).populate('class_id');
      if (!student?.class_id?.class_name) return res.status(404).json({ message: 'Student class was not found.' });
      filter.class_name = student.class_id.class_name;
    } else if (req.user.role === 'parent') {
      const student = await Student.findById(req.user.studentId).populate('class_id');
      if (!student?.class_id?.class_name) return res.status(404).json({ message: 'Student class was not found.' });
      filter.class_name = student.class_id.class_name;
    } else if (req.user.role === 'admin') {
      if (req.query.className && validClassNames.includes(req.query.className)) filter.class_name = req.query.className;
    } else {
      return res.status(403).json({ message: 'You do not have access to ebooks.' });
    }
    if (req.query.subject) filter.subject_name = String(req.query.subject);
    const ebooks = await Ebook.find(filter).sort({ created_at: -1 });
    res.json(ebooks.map((ebook) => ({
      ...ebook.toJSON(),
      file_access_url: `${req.baseUrl}/${ebook.id}/file?token=${encodeURIComponent(jwt.sign({
        purpose: 'ebook-file',
        ebookId: ebook.id,
        role: req.user.role,
        className: req.user.role === 'admin' ? undefined : filter.class_name
      }, getJwtSecret(), { expiresIn: '30m' }))}`
    })));
  } catch (error) { next(error); }
});

export const ebookUploadHandler = [requireRole('admin'), uploadEbook.single('file'), async (req, res, next) => {
  let uploaded;
  let uploadedResourceType = 'raw';
  try {
    const title = String(req.body?.title || '').trim();
    const description = String(req.body?.description || '').trim();
    const subjectName = String(req.body?.subjectName || '').trim();
    if (!title || title.length > 160) return res.status(400).json({ message: 'Enter a title of up to 160 characters.' });
    if (description.length > 500) return res.status(400).json({ message: 'Description must be 500 characters or fewer.' });

    let selectedClasses;
    if (req.body?.classNames === undefined) {
      selectedClasses = [String(req.body?.className || '').trim()];
    } else if (Array.isArray(req.body.classNames)) {
      selectedClasses = req.body.classNames.map((name) => String(name).trim());
    } else {
      try {
        const parsedClasses = JSON.parse(req.body.classNames);
        if (!Array.isArray(parsedClasses)) throw new Error('Expected an array.');
        selectedClasses = parsedClasses.map((name) => String(name).trim());
      } catch {
        return res.status(400).json({ message: 'Select one or more valid classes.' });
      }
    }

    selectedClasses = [...new Set(selectedClasses)];
    if (!selectedClasses.length || selectedClasses.some((className) => !validClassNames.includes(className))) {
      return res.status(400).json({ message: 'Select one or more valid classes.' });
    }
    if (!req.file) return res.status(400).json({ message: 'Choose an ebook file to upload.' });

    const levels = [...new Set(selectedClasses.map(getClassLevel))];
    const subject = await Subject.findOne({ subject_name: subjectName });
    const isStoryBooks = subjectName === 'Story Books';
    const subjectLevels = subject?.class_levels?.length ? subject.class_levels : ['junior'];
    if ((!subject && !isStoryBooks) || (subject && !levels.every((level) => subjectLevels.includes(level)))) {
      return res.status(400).json({ message: 'Select a subject available for every selected class level.' });
    }

    const format = req.file.originalname.split('.').pop().toLowerCase();
    uploaded = await uploadEbookToCloudinary(req.file.buffer, req.file.originalname, format);
    uploadedResourceType = uploaded.resource_type || (['png', 'jpg', 'jpeg'].includes(format) ? 'image' : 'raw');
    const ebookDocuments = selectedClasses.map((className) => new Ebook({
      title,
      description,
      class_name: className,
      subject_name: isStoryBooks ? 'Story Books' : subject.subject_name,
      file_name: req.file.originalname,
      file_url: uploaded.secure_url,
      file_public_id: uploaded.public_id,
      file_format: format,
      uploaded_by: req.user?.email || ''
    }));
    await Promise.all(ebookDocuments.map((ebook) => ebook.validate()));
    let ebooks;
    try {
      ebooks = await Ebook.insertMany(ebookDocuments);
    } catch (error) {
      await Ebook.deleteMany({ _id: { $in: ebookDocuments.map((ebook) => ebook._id) } }).catch((cleanupError) => {
        console.error('Could not roll back partially created ebook class entries:', cleanupError.message);
      });
      throw error;
    }
    res.status(201).json(ebooks.length === 1 ? ebooks[0] : ebooks);
  } catch (error) {
    if (uploaded?.public_id) await deleteFromCloudinary(uploaded.public_id, uploadedResourceType).catch(() => {});
    next(error);
  }
}];

export const ebookDeleteHandler = [requireRole('admin'), async (req, res, next) => {
  try {
    const ebook = await Ebook.findById(req.params.id);
    if (!ebook) return res.status(404).json({ message: 'Ebook not found.' });
    await Ebook.deleteOne({ _id: ebook._id });
    if (ebook.file_public_id) {
      const stillReferenced = await Ebook.exists({ file_public_id: ebook.file_public_id });
      if (!stillReferenced) {
        const resourceType = ['png', 'jpg', 'jpeg'].includes(ebook.file_format) ? 'image' : 'raw';
        await deleteFromCloudinary(ebook.file_public_id, resourceType).catch((error) => {
          console.error('Could not remove ebook from Cloudinary:', error.message);
        });
      }
    }
    res.json({ message: 'Ebook deleted.' });
  } catch (error) { next(error); }
}];

router.post('/', ...ebookUploadHandler);
router.delete('/:id', ...ebookDeleteHandler);

export default router;
