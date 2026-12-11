import { createHash, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import {
  Class,
  Result,
  ResultUploadBatch,
  Session,
  Student,
  Subject,
  Term
} from '../config/db.js';
import { normalizeScore } from './grading.js';
import { parseResultsFromCsv } from './csv.js';
import { subjectSupportsClass } from './subject-level.js';

const SCORE_FIELDS = [
  { key: 'firstCa', label: '1st CA', maximum: 20 },
  { key: 'secondCa', label: '2nd CA', maximum: 20 },
  { key: 'exam', label: 'Exam', maximum: 60 }
];
const ADMISSION_NUMBER_PATTERN = /^ANA\/(?:JSS|SS)[1-3]\/\d{3,}[a-z]?$/i;

const RESULT_SNAPSHOT_FIELDS = [
  'student_id',
  'subject_id',
  'session_id',
  'term_id',
  'class_id',
  'admission_number',
  'student_name',
  'class_name',
  'subject_name',
  'academic_session',
  'term_name',
  'first_ca',
  'second_ca',
  'exam',
  'total',
  'grade',
  'remark',
  'attendance',
  'principal_remark',
  'uploaded_by',
  'upload_batch_id'
];

export class CsvImportError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function issue(code, description, recommendedAction) {
  return { code, description, recommendedAction };
}

function exactScoreNumber(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function validateRawScoreFields(entry) {
  const errors = [];
  const numericScores = {};
  const missingColumns = entry.missingScoreColumns || [];

  for (const field of SCORE_FIELDS) {
    const rawValue = entry[field.key] ?? '';
    if (missingColumns.includes(field.key)) {
      errors.push(issue('missing_column', `Missing ${field.label} column in the CSV.`, 'Add the required score column and provide the original value.'));
    } else if (rawValue === '' || rawValue.trim() === '') {
      errors.push(issue('missing', `Missing ${field.label} score.`, 'Enter the score from the source record; empty values are not changed to zero.'));
    } else {
      const scoreValue = exactScoreNumber(rawValue);
      if (scoreValue === null) {
        errors.push(issue('invalid_score', `${field.label} value "${rawValue}" is not a valid numerical score.`, 'Check the source record and enter a valid number without rounding or substitution.'));
      } else if (scoreValue < 0 || scoreValue > field.maximum) {
        errors.push(issue('score_out_of_range', `${field.label} score exceeds the permitted range of 0 to ${field.maximum}.`, 'Review the source value and correct it manually; the system will not clamp or round it.'));
      } else {
        numericScores[field.key] = scoreValue;
      }
    }
  }

  const attendanceValue = entry.attendance ?? '';
  if (attendanceValue !== '' && attendanceValue.trim() !== '') {
    const attendance = exactScoreNumber(attendanceValue);
    if (attendance === null || attendance < 0) {
      errors.push(issue('invalid_attendance', `Attendance value "${attendanceValue}" is invalid.`, 'Enter a non-negative numeric attendance value or leave the field empty.'));
    } else {
      numericScores.attendance = attendance;
    }
  }

  return { errors, numericScores };
}

function resultKey(studentId, subjectId, sessionId, termId) {
  return [studentId, subjectId, sessionId, termId].map(String).join(':');
}

function rawDuplicateKey(entry, selectedSession, selectedTerm) {
  return JSON.stringify([
    entry.admissionNumber,
    entry.className,
    entry.subject,
    entry.session || selectedSession,
    entry.term || selectedTerm
  ]);
}

function snapshotResult(result) {
  const source = result.toObject ? result.toObject() : result;
  return Object.fromEntries(RESULT_SNAPSHOT_FIELDS
    .filter((field) => source[field] !== undefined)
    .map((field) => [field, source[field]]));
}

function selectedLookupError(value, label) {
  if (!value) return new CsvImportError(400, `${label} not selected`);
  if (!mongoose.Types.ObjectId.isValid(value)) {
    return new CsvImportError(400, `Invalid ${label.toLowerCase()} selection`);
  }
  return null;
}

export async function buildResultCsvPreview({ rawCsv, sessionId, termId, classId = '' }) {
  if (typeof rawCsv !== 'string' || rawCsv.length === 0) {
    throw new CsvImportError(400, 'CSV file is empty');
  }
  const sessionError = selectedLookupError(sessionId, 'Academic session');
  if (sessionError) throw sessionError;
  const termError = selectedLookupError(termId, 'Term');
  if (termError) throw termError;
  if (classId && !mongoose.Types.ObjectId.isValid(classId)) {
    throw new CsvImportError(400, 'Invalid class selection');
  }

  const [selectedSession, selectedTerm, selectedClass] = await Promise.all([
    Session.findById(sessionId),
    Term.findById(termId),
    classId ? Class.findById(classId) : Promise.resolve(null)
  ]);
  if (!selectedSession) throw new CsvImportError(400, 'Selected academic session was not found');
  if (!selectedTerm) throw new CsvImportError(400, 'Selected term was not found');
  if (classId && !selectedClass) throw new CsvImportError(400, 'Selected class was not found');

  const parsed = parseResultsFromCsv(rawCsv, {
    sessionName: selectedSession.session_name,
    termName: selectedTerm.term_name
  });
  const [students, subjects] = await Promise.all([
    Student.find().populate('class_id').lean(),
    Subject.find().lean()
  ]);

  const studentByAdmission = new Map(students.map((student) => [student.admission_number, student]));
  const subjectByName = new Map(subjects.map((subject) => [subject.subject_name, subject]));
  const seenFileRecords = new Set();
  const rows = [];

  for (const entry of parsed.entries) {
    const errors = [];
    for (const headerError of parsed.errors) {
      errors.push(issue('csv_format', headerError, 'Correct the CSV headers without changing any source values.'));
    }

    if (entry.admissionNumber === '') {
      errors.push(issue('missing', 'Missing admission number.', 'Enter the student admission number exactly as recorded.'));
    } else if (!ADMISSION_NUMBER_PATTERN.test(entry.admissionNumber)) {
      errors.push(issue('invalid_admission', `Invalid admission number "${entry.admissionNumber}".`, 'Check the source record and correct it manually; the system will not reformat it.'));
    }

    if (entry.studentName === '') {
      errors.push(issue('missing', 'Missing student name.', 'Enter the student name exactly as recorded.'));
    }
    if (entry.className === '') {
      errors.push(issue('missing', 'Missing class name.', 'Enter the class name exactly as configured.'));
    }
    if (entry.subject === '') {
      errors.push(issue('missing', 'Missing subject name.', 'Enter the subject name exactly as configured.'));
    }

    const student = studentByAdmission.get(entry.admissionNumber);
    if (entry.admissionNumber !== '' && ADMISSION_NUMBER_PATTERN.test(entry.admissionNumber) && !student) {
      errors.push(issue('student_not_found', `Student admission number "${entry.admissionNumber}" was not found.`, 'Verify the admission number against the selected class roster.'));
    }

    const studentName = student
      ? `${student.first_name || ''} ${student.last_name || ''}`
      : '';
    const actualClass = student?.class_id?.class_name || '';
    if (student && entry.studentName !== studentName) {
      errors.push(issue('name_mismatch', `Student name does not exactly match the record for "${entry.admissionNumber}".`, 'Verify the original name and correct it manually; no name correction is applied automatically.'));
    }
    if (student && entry.className !== actualClass) {
      errors.push(issue('class_mismatch', `Class "${entry.className}" does not match the student's class "${actualClass}".`, 'Verify the class in the source file and student roster; the class will not be changed automatically.'));
    }
    if (student && selectedClass && String(student.class_id?._id) !== String(selectedClass._id)) {
      errors.push(issue('student_not_in_selected_class', `Student "${entry.admissionNumber}" is not enrolled in the selected class "${selectedClass.class_name}".`, 'Select the student’s actual class or correct the source data manually.'));
    }

    const subject = subjectByName.get(entry.subject);
    if (entry.subject !== '' && !subject) {
      errors.push(issue('subject_not_found', `Subject "${entry.subject}" does not exactly match a configured subject.`, 'Use the configured subject name after administrator review; the uploaded subject is not renamed.'));
    } else if (subject && actualClass && !subjectSupportsClass(subject, actualClass)) {
      errors.push(issue('subject_not_assigned', `Subject "${entry.subject}" is not assigned to ${actualClass}.`, 'Assign the subject to this class in subject settings or remove/correct the row after review.'));
    }

    const selectedRowSession = selectedSession;
    const selectedRowTerm = selectedTerm;
    if (entry.session && entry.session !== selectedSession.session_name) {
      errors.push(issue('session_mismatch', `Academic session "${entry.session}" does not match the selected session "${selectedSession.session_name}".`, 'Correct the source value or select the intended session; the value will not be changed automatically.'));
    }
    if (entry.term && entry.term !== selectedTerm.term_name) {
      errors.push(issue('term_mismatch', `Term "${entry.term}" does not match the selected term "${selectedTerm.term_name}".`, 'Correct the source value or select the intended term; the value will not be changed automatically.'));
    }

    const duplicateKey = rawDuplicateKey(entry, selectedSession.session_name, selectedTerm.term_name);
    const isDuplicateInFile = seenFileRecords.has(duplicateKey);
    if (isDuplicateInFile) {
      errors.push(issue('duplicate_file', 'Duplicate subject result for this student, class, session, and term.', 'Keep one source row or correct the duplicate after administrator review.'));
    } else {
      seenFileRecords.add(duplicateKey);
    }

    const scoreValidation = validateRawScoreFields(entry);
    errors.push(...scoreValidation.errors);

    const resolved = {
      entry,
      student,
      subject,
      session: selectedRowSession,
      term: selectedRowTerm,
      numericScores: scoreValidation.numericScores,
    };
    rows.push({
      rowNumber: entry.rowNumber,
      studentName: entry.studentName,
      admissionNumber: entry.admissionNumber,
      className: entry.className,
      subject: entry.subject,
      firstCa: entry.firstCa,
      secondCa: entry.secondCa,
      exam: entry.exam,
      total: '',
      status: errors.length ? 'invalid' : 'valid',
      errors,
      existingResultId: null,
      existingUpdatedAt: null,
      resolved
    });
  }

  const usableRows = rows.filter((row) => row.status === 'valid');
  const studentIds = [...new Set(usableRows.map((row) => row.resolved.student?._id).filter(Boolean))];
  const subjectIds = [...new Set(usableRows.map((row) => row.resolved.subject?._id).filter(Boolean))];
  const sessionIds = [...new Set(usableRows.map((row) => row.resolved.session?._id).filter(Boolean))];
  const termIds = [...new Set(usableRows.map((row) => row.resolved.term?._id).filter(Boolean))];
  const existingResults = studentIds.length && subjectIds.length && sessionIds.length && termIds.length
    ? await Result.find({
      student_id: { $in: studentIds },
      subject_id: { $in: subjectIds },
      session_id: { $in: sessionIds },
      term_id: { $in: termIds }
    }).select('_id student_id subject_id session_id term_id updated_at').lean()
    : [];
  const existingByKey = new Map(existingResults.map((result) => [
    resultKey(result.student_id, result.subject_id, result.session_id, result.term_id),
    result
  ]));

  for (const row of usableRows) {
    const { student, subject, session, term } = row.resolved;
    const existing = existingByKey.get(resultKey(student._id, subject._id, session._id, term._id));
    if (existing) {
      row.status = 'existing';
      row.existingResultId = existing._id.toString();
      row.existingUpdatedAt = existing.updated_at || null;
      row.errors.push(issue('existing_result', 'A result already exists for this student, subject, session, and term.', 'Enable the explicit overwrite option to replace it, or proceed to leave it unchanged.'));
    }
  }

  const reviewState = {
    sourceHash: createHash('sha256').update(rawCsv, 'utf8').digest('hex'),
    sessionId: String(selectedSession._id),
    termId: String(selectedTerm._id),
    classId: selectedClass ? String(selectedClass._id) : '',
    rows: rows.map((row) => [
      row.rowNumber,
      row.status,
      row.existingResultId,
      row.existingUpdatedAt ? new Date(row.existingUpdatedAt).toISOString() : ''
    ])
  };
  const reviewToken = createHash('sha256').update(JSON.stringify(reviewState)).digest('hex');
  const allErrors = rows.flatMap((row) => row.errors);
  const duplicateRecords = rows.filter((row) => row.errors.some((item) => item.code === 'duplicate_file' || item.code === 'existing_result')).length;
  const preview = {
    reviewToken,
    headers: parsed.headers,
    globalErrors: parsed.entries.length ? [] : parsed.errors.map((description) => ({
      rowNumber: 1,
      studentName: '',
      admissionNumber: '',
      subject: '',
      errors: [issue('csv_format', description, 'Correct the CSV format and review the detected headers.')]
    })),
    summary: {
      totalStudents: new Set(rows.map((row) => row.admissionNumber).filter(Boolean)).size,
      totalSubjects: new Set(rows.map((row) => row.subject).filter(Boolean)).size,
      totalRecords: rows.length,
      validRecords: rows.filter((row) => row.status === 'valid' || row.status === 'existing').length,
      invalidRecords: rows.filter((row) => row.status === 'invalid').length
        + (rows.length === 0 ? Math.max(parsed.errors.length, 1) : 0),
      duplicateRecords,
      existingRecords: rows.filter((row) => row.status === 'existing').length,
      missingValues: allErrors.filter((item) => item.code === 'missing' || item.code === 'missing_column').length
    },
    rows: rows.map(({ resolved, existingUpdatedAt, ...row }) => row),
    selectedSession: selectedSession.session_name,
    selectedTerm: selectedTerm.term_name,
    selectedClass: selectedClass?.class_name || ''
  };

  return { preview, rows, selectedSession, selectedTerm, selectedClass };
}

export async function confirmResultCsvImport({
  rawCsv,
  fileName,
  sessionId,
  termId,
  classId,
  reviewToken,
  overwriteExisting,
  uploadedBy
}) {
  const inspection = await buildResultCsvPreview({ rawCsv, sessionId, termId, classId });
  if (!reviewToken || reviewToken !== inspection.preview.reviewToken) {
    throw new CsvImportError(409, 'CSV data or existing results changed after preview. Review the refreshed preview before confirming.', {
      preview: inspection.preview
    });
  }

  const mongoSession = await mongoose.startSession();
  let batch;
  const resultChanges = [];
  const importedRecords = [];
  let savedCount = 0;
  let rejectedCount = inspection.preview.summary.invalidRecords;

  try {
    mongoSession.startTransaction();
    const batchId = randomUUID();
    const classes = [...new Set(inspection.rows.map((row) => row.className).filter(Boolean))];

    for (const row of inspection.rows) {
      if (row.status === 'invalid') continue;
      if (row.status === 'existing' && !overwriteExisting) {
        rejectedCount += 1;
        row.errors.push(issue('existing_not_overwritten', 'Existing result was not changed because overwrite was not confirmed.', 'Confirm overwrite explicitly or leave the existing result unchanged.'));
        row.status = 'rejected';
        continue;
      }

      const { entry, student, subject, session, term, numericScores } = row.resolved;
      const calculated = normalizeScore({
        firstCa: numericScores.firstCa,
        secondCa: numericScores.secondCa,
        exam: numericScores.exam
      });
      const classDoc = student.class_id?._id
        ? await Class.findById(student.class_id._id).session(mongoSession)
        : await Class.findOne({ class_name: entry.className }).session(mongoSession);
      const fields = {
        student_id: student._id,
        subject_id: subject._id,
        session_id: session._id,
        term_id: term._id,
        class_id: classDoc?._id || student.class_id?._id || null,
        admission_number: entry.admissionNumber,
        student_name: entry.studentName,
        class_name: entry.className,
        subject_name: entry.subject,
        academic_session: session.session_name,
        term_name: term.term_name,
        first_ca: entry.firstCa,
        second_ca: entry.secondCa,
        exam: entry.exam,
        total: calculated.total,
        grade: calculated.grade,
        remark: calculated.remark,
        attendance: numericScores.attendance ?? null,
        principal_remark: entry.principalRemark === '' ? null : entry.principalRemark,
        uploaded_by: uploadedBy,
        upload_batch_id: batchId
      };

      let savedResult;
      if (row.status === 'existing') {
        const existing = await Result.findById(row.existingResultId).session(mongoSession);
        if (
          !existing ||
          (row.existingUpdatedAt && existing.updated_at?.getTime() !== new Date(row.existingUpdatedAt).getTime())
        ) {
          throw new CsvImportError(409, 'An existing result changed after preview. Review the refreshed preview before confirming.', {
            preview: inspection.preview
          });
        }
        resultChanges.push({
          action: 'updated',
          resultId: existing._id.toString(),
          before: snapshotResult(existing)
        });
        existing.set(fields);
        savedResult = await existing.save({ session: mongoSession });
        resultChanges[resultChanges.length - 1].afterUpdatedAt = savedResult.updated_at;
        resultChanges[resultChanges.length - 1].after = snapshotResult(savedResult);
        row.errors = row.errors.filter((item) => item.code !== 'existing_result');
        row.status = 'updated';
      } else {
        savedResult = await Result.create([fields], { session: mongoSession }).then(([created]) => created);
        resultChanges.push({
          action: 'inserted',
          resultId: savedResult._id.toString(),
          afterUpdatedAt: savedResult.updated_at,
          after: snapshotResult(savedResult)
        });
        row.status = 'uploaded';
      }

      savedCount += 1;
      importedRecords.push({
        rowNumber: entry.rowNumber,
        resultId: savedResult._id.toString(),
        admissionNumber: entry.admissionNumber,
        studentName: entry.studentName,
        className: entry.className,
        subject: entry.subject,
        firstCa: entry.firstCa,
        secondCa: entry.secondCa,
        exam: entry.exam,
        total: calculated.total,
        status: row.status
      });
    }

    const historyRows = [
      ...(inspection.preview.globalErrors || []).map((row) => ({
        ...row,
        status: 'invalid'
      })),
      ...inspection.rows.map((row) => ({
      rowNumber: row.rowNumber,
      studentName: row.studentName,
      admissionNumber: row.admissionNumber,
      className: row.className,
      subject: row.subject,
      firstCa: row.firstCa,
      secondCa: row.secondCa,
      exam: row.exam,
      total: row.total,
      status: row.status,
      errors: row.errors
      }))
    ];
    const status = savedCount === 0 ? 'rejected' : rejectedCount ? 'partial' : 'uploaded';
    const batchSessionIds = [...new Set(inspection.rows
      .filter((row) => row.status === 'uploaded' || row.status === 'updated')
      .map((row) => row.resolved.session?._id)
      .filter(Boolean))];
    const batchTermIds = [...new Set(inspection.rows
      .filter((row) => row.status === 'uploaded' || row.status === 'updated')
      .map((row) => row.resolved.term?._id)
      .filter(Boolean))];

    const batchData = {
      batch_id: batchId,
      file_name: fileName || 'results.csv',
      class_name: inspection.selectedClass?.class_name
        || (classes.length === 1 ? classes[0] : classes.length ? `Multiple classes: ${classes.join(', ')}` : ''),
      session_id: batchSessionIds[0] || inspection.selectedSession._id,
      term_id: batchTermIds[0] || inspection.selectedTerm._id,
      academic_session: inspection.selectedSession.session_name,
      term_name: inspection.selectedTerm.term_name,
      uploaded_by: uploadedBy,
      status,
      record_count: inspection.rows.length,
      uploaded_count: savedCount,
      rejected_count: rejectedCount,
      duplicate_count: inspection.preview.summary.duplicateRecords,
      source_csv: rawCsv,
      validation_report: historyRows,
      imported_records: importedRecords,
      result_changes: resultChanges
    };
    if (Buffer.byteLength(JSON.stringify(batchData), 'utf8') > 12 * 1024 * 1024) {
      throw new CsvImportError(413, 'The preserved upload and validation report are too large for one history record. Split the CSV and preview again.');
    }
    batch = await ResultUploadBatch.create([batchData], { session: mongoSession }).then(([created]) => created);

    await mongoSession.commitTransaction();
    return {
      success: true,
      batchId: batch.batch_id,
      status: batch.status,
      message: `Processed ${inspection.rows.length} result record(s): ${savedCount} uploaded, ${rejectedCount} rejected.`,
      studentsCount: new Set(importedRecords.map((record) => record.admissionNumber)).size,
      resultsCount: savedCount,
      rejectedCount,
      sessionName: inspection.selectedSession.session_name,
      termName: inspection.selectedTerm.term_name,
      students: [...new Map(importedRecords.map((record) => [record.admissionNumber, {
        id: inspection.rows.find((row) => row.admissionNumber === record.admissionNumber)?.resolved.student?._id.toString(),
        admissionNumber: record.admissionNumber,
        name: record.studentName,
        className: record.className
      }])).values()]
    };
  } catch (error) {
    await mongoSession.abortTransaction();
    throw error;
  } finally {
    await mongoSession.endSession();
  }
}

export async function rollbackResultCsvBatch(batchId, rolledBackBy) {
  if (!mongoose.Types.ObjectId.isValid(batchId) && !/^[0-9a-f-]{36}$/i.test(batchId)) {
    throw new CsvImportError(400, 'Invalid upload batch ID');
  }
  const mongoSession = await mongoose.startSession();
  try {
    mongoSession.startTransaction();
    const batch = await ResultUploadBatch.findOne({ batch_id: batchId }).session(mongoSession);
    if (!batch) throw new CsvImportError(404, 'Upload batch not found');
    if (batch.status === 'rolled_back') throw new CsvImportError(409, 'This upload batch has already been rolled back');

    const currentResults = [];
    for (const change of batch.result_changes || []) {
      const current = await Result.findById(change.resultId).session(mongoSession);
      if (!current) throw new CsvImportError(409, 'A result from this batch no longer exists; rollback was not applied.');
      const expectedUpdatedAt = change.afterUpdatedAt ? new Date(change.afterUpdatedAt).getTime() : null;
      if (
        (expectedUpdatedAt && current.updated_at?.getTime() !== expectedUpdatedAt)
        || !change.after
        || JSON.stringify(snapshotResult(current)) !== JSON.stringify(change.after)
      ) {
        throw new CsvImportError(409, 'A result from this batch was edited after upload; rollback was not applied.');
      }
      currentResults.push({ change, current });
    }

    for (const { change, current } of currentResults) {
      if (change.action === 'inserted') {
        await Result.deleteOne({ _id: current._id }, { session: mongoSession });
      } else {
        current.set(change.before);
        current.markModified('class_id');
        await current.save({ session: mongoSession });
      }
    }

    batch.status = 'rolled_back';
    batch.rolled_back_at = new Date();
    batch.rolled_back_by = rolledBackBy;
    await batch.save({ session: mongoSession });
    await mongoSession.commitTransaction();
    return { success: true, batchId, status: batch.status };
  } catch (error) {
    await mongoSession.abortTransaction();
    throw error;
  } finally {
    await mongoSession.endSession();
  }
}
