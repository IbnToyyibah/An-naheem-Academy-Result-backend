import multer from 'multer';

const storage = multer.memoryStorage();

export const uploadPassport = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['image/jpeg', 'image/jpg', 'image/png'].includes(file.mimetype)) return cb(null, true);
    cb(new Error('Only JPG, JPEG, and PNG images are allowed'));
  }
});

export const uploadCsv = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const isCsvMime = [
      'text/csv',
      'application/vnd.ms-excel',
      'text/plain',
      'application/csv',
      'text/comma-separated-values'
    ].includes(file.mimetype);
    const isCsvExt = (file.originalname || '').toLowerCase().endsWith('.csv');
    if (isCsvMime || isCsvExt) return cb(null, true);
    cb(new Error('Only CSV files (.csv) are allowed'));
  }
});

const ebookExtensions = new Set(['.pdf', '.doc', '.docx', '.png', '.jpg', '.jpeg']);
const ebookMimeTypes = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/octet-stream',
  'application/zip',
  'image/png',
  'image/jpeg'
]);

export const uploadEbook = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const extension = (file.originalname || '').toLowerCase().match(/\.[^.]+$/)?.[0];
    if (ebookExtensions.has(extension) && ebookMimeTypes.has(file.mimetype?.toLowerCase())) return cb(null, true);
    cb(new Error('Only PDF, Word (.doc/.docx), PNG, and JPEG files are allowed'));
  }
});
