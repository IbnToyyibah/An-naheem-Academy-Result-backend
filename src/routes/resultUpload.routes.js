import { Router } from 'express';
import { ResultUploadBatch } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { uploadCsv } from '../middleware/upload.js';
import {
  buildResultCsvPreview,
  confirmResultCsvImport,
  CsvImportError,
  rollbackResultCsvBatch
} from '../utils/resultCsvImport.js';

const router = Router();
router.use(authenticate, requireRole('admin'));

function getCsvData(req) {
  return req.file?.buffer?.toString('utf8')
    ?? (typeof req.body?.csvText === 'string' ? req.body.csvText : '');
}

function sendCsvError(error, res, next) {
  if (error instanceof CsvImportError || Number.isInteger(error.status)) {
    return res.status(error.status).json({
      message: error.message,
      ...error.details
    });
  }
  return next(error);
}

function summarizeBatch(batch) {
  return {
    id: batch._id?.toString(),
    batchId: batch.batch_id,
    fileName: batch.file_name,
    className: batch.class_name,
    sessionId: batch.session_id?.toString?.() ?? batch.session_id,
    termId: batch.term_id?.toString?.() ?? batch.term_id,
    sessionName: batch.academic_session,
    termName: batch.term_name,
    uploadedBy: batch.uploaded_by,
    status: batch.status,
    recordCount: batch.record_count,
    uploadedCount: batch.uploaded_count,
    rejectedCount: batch.rejected_count,
    duplicateCount: batch.duplicate_count,
    uploadedAt: batch.created_at,
    rolledBackAt: batch.rolled_back_at,
    rolledBackBy: batch.rolled_back_by
  };
}

router.post('/upload-csv/preview', uploadCsv.single('csvFile'), async (req, res, next) => {
  try {
    const result = await buildResultCsvPreview({
      rawCsv: getCsvData(req),
      sessionId: req.body.sessionId,
      termId: req.body.termId,
      classId: req.body.classId || ''
    });
    res.json(result.preview);
  } catch (error) {
    sendCsvError(error, res, next);
  }
});

router.post('/upload-csv/confirm', uploadCsv.single('csvFile'), async (req, res, next) => {
  if (req.body.confirmUpload !== 'true') {
    return res.status(400).json({ message: 'Explicit administrator confirmation is required before saving results.' });
  }

  try {
    const result = await confirmResultCsvImport({
      rawCsv: getCsvData(req),
      fileName: req.file?.originalname || req.body.fileName || 'results.csv',
      sessionId: req.body.sessionId,
      termId: req.body.termId,
      classId: req.body.classId || '',
      reviewToken: req.body.reviewToken,
      overwriteExisting: req.body.overwriteExisting === 'true',
      uploadedBy: req.user.email || 'Admin'
    });
    res.json(result);
  } catch (error) {
    sendCsvError(error, res, next);
  }
});

router.post('/upload-csv', (_req, res) => {
  res.status(400).json({
    message: 'CSV uploads now require a preview followed by explicit confirmation.',
    previewEndpoint: '/results/upload-csv/preview',
    confirmEndpoint: '/results/upload-csv/confirm'
  });
});

router.get('/upload-batches', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const batches = await ResultUploadBatch.find()
      .sort({ created_at: -1 })
      .limit(limit)
      .select('-source_csv -validation_report -imported_records -result_changes')
      .lean();
    res.json(batches.map(summarizeBatch));
  } catch (error) {
    next(error);
  }
});

router.get('/upload-batches/:batchId/report', async (req, res, next) => {
  try {
    const batch = await ResultUploadBatch.findOne({ batch_id: req.params.batchId })
      .select('batch_id file_name validation_report record_count rejected_count uploaded_count')
      .lean();
    if (!batch) return res.status(404).json({ message: 'Upload batch not found' });
    res.json({
      batchId: batch.batch_id,
      fileName: batch.file_name,
      recordCount: batch.record_count,
      uploadedCount: batch.uploaded_count,
      rejectedCount: batch.rejected_count,
      rows: batch.validation_report || []
    });
  } catch (error) {
    next(error);
  }
});

router.get('/upload-batches/:batchId', async (req, res, next) => {
  try {
    const batch = await ResultUploadBatch.findOne({ batch_id: req.params.batchId })
      .select('-source_csv -result_changes')
      .lean();
    if (!batch) return res.status(404).json({ message: 'Upload batch not found' });
    res.json({
      ...summarizeBatch(batch),
      rows: batch.validation_report || [],
      uploadedRecords: batch.imported_records || []
    });
  } catch (error) {
    next(error);
  }
});

router.post('/upload-batches/:batchId/rollback', async (req, res, next) => {
  try {
    const result = await rollbackResultCsvBatch(req.params.batchId, req.user.email || 'Admin');
    res.json(result);
  } catch (error) {
    sendCsvError(error, res, next);
  }
});

export default router;
