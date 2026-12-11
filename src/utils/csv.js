/**
 * Robust CSV parser and generator for result uploads.
 * Complies with RFC 4180 (quotes, commas, newlines within quotes, escaped quotes)
 * and supports BOM, auto-delimiter detection (comma, semicolon, tab),
 * both row-by-row and wide matrix format.
 */
import { subjectSupportsClass } from './subject-level.js';

/**
 * Parses raw CSV string or Buffer into array of string arrays.
 */
export function parseCsvText(rawText, { preserveWhitespace = false } = {}) {
  if (!rawText) return [];

  // Strip BOM if present
  let text = String(rawText);
  if (text.charCodeAt(0) === 0xFEFF) {
    text = text.slice(1);
  }

  // Detect delimiter by checking the first non-empty line
  const firstLine = text.split(/\r\n|\n|\r/)[0] || '';
  let delimiter = ',';
  const commaCount = (firstLine.match(/,/g) || []).length;
  const semiCount = (firstLine.match(/;/g) || []).length;
  const tabCount = (firstLine.match(/\t/g) || []).length;

  if (semiCount > commaCount && semiCount > tabCount) {
    delimiter = ';';
  } else if (tabCount > commaCount && tabCount > semiCount) {
    delimiter = '\t';
  }

  const rows = [];
  let currentRow = [];
  let currentCell = '';
  let insideQuote = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = text[i + 1];

    if (char === '"') {
      if (insideQuote && nextChar === '"') {
        // Escaped quote
        currentCell += '"';
        i++;
      } else {
        // Toggle quote state
        insideQuote = !insideQuote;
      }
    } else if (char === delimiter && !insideQuote) {
      currentRow.push(preserveWhitespace ? currentCell : currentCell.trim());
      currentCell = '';
    } else if ((char === '\r' || char === '\n') && !insideQuote) {
      // Handle CRLF or LF
      if (char === '\r' && nextChar === '\n') {
        i++;
      }
      currentRow.push(preserveWhitespace ? currentCell : currentCell.trim());
      currentCell = '';

      // Ignore empty trailing rows
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
    } else {
      currentCell += char;
    }
  }

  // Final cell and row if file did not end with newline
  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(preserveWhitespace ? currentCell : currentCell.trim());
    if (currentRow.some((cell) => cell.length > 0)) {
      rows.push(currentRow);
    }
  }

  return rows;
}

/**
 * Standardize column header strings for flexible matching.
 */
export function normalizeHeaderKey(header) {
  return String(header || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

/**
 * Student header synonym mappings
 */
export const STUDENT_FIELD_SYNONYMS = {
  first_name: ['first_name', 'firstname', 'first', 'fname', 'given_name', 'first_names'],
  last_name: ['last_name', 'lastname', 'surname', 'last', 'lname', 'family_name'],
  student_name: ['student_name', 'name', 'full_name', 'studentname', 'student', 'learner_name', 'pupil_name'],
  admission_number: ['admission_number', 'admission_no', 'adm_no', 'adm_number', 'admissionno', 'reg_no', 'student_id', 'admission'],
  class_name: ['class', 'class_name', 'classname', 'grade', 'class_id', 'target_class', 'level', 'arm'],
  gender: ['gender', 'sex'],
  date_of_birth: ['date_of_birth', 'dob', 'birth_date', 'birthdate', 'dateofbirth'],
  parent_name: ['parent_name', 'parent', 'guardian_name', 'guardian', 'father_name', 'mother_name', 'parent_guardian'],
  parent_phone: ['parent_phone', 'phone', 'phone_number', 'mobile', 'parent_mobile', 'guardian_phone', 'telephone'],
  parent_email: ['parent_email', 'email', 'parent_email_address', 'guardian_email']
};

export function matchStudentField(headerKey) {
  for (const [field, synonyms] of Object.entries(STUDENT_FIELD_SYNONYMS)) {
    if (synonyms.includes(headerKey)) return field;
  }
  return null;
}

export function parseStudentRows(csvText) {
  const rows = parseCsvText(csvText);
  if (!rows.length) {
    throw new Error('CSV file is empty');
  }

  const headers = rows[0].map(normalizeHeaderKey);
  const columns = headers.map(matchStudentField);
  const hasNameFields = columns.includes('first_name') || columns.includes('last_name');
  const hasStudentName = columns.includes('student_name');

  if (!hasNameFields && !hasStudentName) {
    throw new Error('CSV must include first_name and last_name, or a student_name column');
  }

  const entries = [];
  const errors = [];

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    if (!row.some((cell) => cell.trim())) continue;

    const record = {};
    row.forEach((value, columnIndex) => {
      const field = columns[columnIndex];
      if (field) record[field] = value.trim();
    });

    let firstName = record.first_name || '';
    let lastName = record.last_name || '';
    if ((!firstName || !lastName) && record.student_name) {
      const nameParts = record.student_name.trim().split(/\s+/);
      firstName = firstName || nameParts.shift() || '';
      lastName = lastName || nameParts.join(' ');
    }

    if (!firstName || !lastName) {
      errors.push(`Row ${rowIndex + 1}: First and last names are required`);
      continue;
    }

    const gender = record.gender
      ? record.gender.charAt(0).toUpperCase() + record.gender.slice(1).toLowerCase()
      : 'Male';
    if (!['Male', 'Female'].includes(gender)) {
      errors.push(`Row ${rowIndex + 1}: Gender must be Male or Female`);
      continue;
    }

    entries.push({
      rowNumber: rowIndex + 1,
      firstName,
      lastName,
      admissionNumber: record.admission_number || '',
      className: record.class_name || '',
      gender,
      dateOfBirth: record.date_of_birth || '',
      parentName: record.parent_name || '',
      parentPhone: record.parent_phone || '',
      parentEmail: record.parent_email || ''
    });
  }

  if (!entries.length && !errors.length) {
    errors.push('CSV contains no student rows');
  }

  return { entries, errors };
}

/**
 * Header synonym mappings
 */
const FIELD_SYNONYMS = {
  admission_number: [
    'admission_number', 'admission_no', 'adm_no', 'adm_number', 'admissionno',
    'student_id', 'admission', 'reg_no', 'registration_number', 'student_admission_number'
  ],
  student_name: [
    'student_name', 'name', 'full_name', 'student', 'studentname'
  ],
  class_name: ['class', 'class_name', 'classname', 'grade', 'target_class', 'level'],
  subject: [
    'subject', 'subject_name', 'course', 'course_name', 'subjectname'
  ],
  first_ca: [
    'first_ca', '1st_ca', 'ca1', 'ca_1', 'firstca', '1stca', 'test_1', 'assessment_1',
    'first_continuous_assessment', 'first_ca_20', '1st_ca_20'
  ],
  second_ca: [
    'second_ca', '2nd_ca', 'ca2', 'ca_2', 'secondca', '2ndca', 'test_2', 'assessment_2',
    'second_continuous_assessment', 'second_ca_20', '2nd_ca_20'
  ],
  exam: [
    'exam', 'examination', 'exam_score', 'exams', 'exam_60', 'examination_60', 'final_exam'
  ],
  attendance: [
    'attendance', 'attendance_score', 'attendance_days', 'days_present', 'present'
  ],
  principal_remark: [
    'principal_remark', 'principal_remarks', 'remark', 'remarks', 'comment',
    'principal_comment', 'comments', 'teacher_remark'
  ],
  session: [
    'session', 'session_name', 'academic_session'
  ],
  term: [
    'term', 'term_name', 'academic_term'
  ]
};

function matchKnownField(headerKey) {
  for (const [field, synonyms] of Object.entries(FIELD_SYNONYMS)) {
    if (synonyms.includes(headerKey)) return field;
  }
  return null;
}

/**
 * Parse rows into structured result objects.
 * Supports both row-by-row format and wide table format.
 */
export function parseResultsFromCsv(csvText, fallbackMeta = {}) {
  const rows = parseCsvText(csvText, { preserveWhitespace: true });
  if (!rows.length) {
    return { entries: [], errors: ['CSV file is empty'], headers: [] };
  }

  const rawHeaders = rows[0];
  const headerKeys = rawHeaders.map(normalizeHeaderKey);
  const errors = [];
  const mappedFields = headerKeys.map(matchKnownField);
  const fieldIndexes = new Map();
  mappedFields.forEach((field, index) => {
    if (!field) return;
    if (!fieldIndexes.has(field)) fieldIndexes.set(field, []);
    fieldIndexes.get(field).push(index);
  });
  for (const [field, indexes] of fieldIndexes) {
    if (indexes.length > 1) {
      errors.push(`Duplicate "${field}" columns detected in headers: ${rawHeaders.join(', ')}`);
    }
  }

  const firstIndex = (field) => fieldIndexes.get(field)?.[0];
  const hasSubjectColumn = firstIndex('subject') !== undefined;
  const dataRows = rows.slice(1).map((cells, index) => ({ cells, rowNumber: index + 2 }))
    .filter(({ cells }) => cells.some((cell) => String(cell).trim().length > 0));
  const entries = [];
  if (!dataRows.length) errors.push('CSV contains no result rows');

  if (hasSubjectColumn) {
    const requiredFields = ['admission_number', 'student_name', 'class_name', 'subject', 'first_ca', 'second_ca', 'exam'];
    const missingFields = requiredFields.filter((field) => firstIndex(field) === undefined);
    missingFields.forEach((field) => errors.push(`Missing required "${field}" column. Detected headers: ${rawHeaders.join(', ')}`));

    for (const { cells, rowNumber } of dataRows) {
      const read = (field) => {
        const index = firstIndex(field);
        return index === undefined ? '' : (cells[index] ?? '');
      };
      entries.push({
        rowNumber,
        admissionNumber: read('admission_number'),
        studentName: read('student_name'),
        className: read('class_name'),
        subject: read('subject'),
        firstCa: read('first_ca'),
        secondCa: read('second_ca'),
        exam: read('exam'),
        attendance: read('attendance'),
        principalRemark: read('principal_remark'),
        session: read('session') || fallbackMeta.sessionName || '',
        term: read('term') || fallbackMeta.termName || '',
        missingScoreColumns: ['first_ca', 'second_ca', 'exam'].filter((field) => firstIndex(field) === undefined),
        sourceRow: cells
      });
    }
  } else {
    const subjectColumnRegex = /^(.+?)_(?:1st_?ca|first_?ca|ca_?1|2nd_?ca|second_?ca|ca_?2|exam|examination)$/i;
    const wideSubjectColumns = [];
    headerKeys.forEach((key, index) => {
      const match = key.match(subjectColumnRegex);
      if (!match) return;
      const rawHeader = rawHeaders[index];
      const rawSubject = rawHeader.replace(/[\s_-]*(?:1st\s*_?\s*ca|first\s*_?\s*ca|ca_?\s*1|2nd\s*_?\s*ca|second\s*_?\s*ca|ca_?\s*2|examination|exam)$/i, '');
      let scoreType = 'exam';
      if (/1st|first|ca_?1/i.test(key)) scoreType = 'first_ca';
      else if (/2nd|second|ca_?2/i.test(key)) scoreType = 'second_ca';
      wideSubjectColumns.push({ index, subjectName: rawSubject, scoreType });
    });

    if (!wideSubjectColumns.length) {
      errors.push(`Could not detect result subject columns. Expected row headers admission_number, student_name, class, subject, first_ca, second_ca, exam or wide headers such as Mathematics_1st_CA. Detected headers: ${rawHeaders.join(', ')}`);
    } else {
      ['admission_number', 'student_name', 'class_name'].forEach((field) => {
        if (firstIndex(field) === undefined) {
          errors.push(`Missing required "${field}" column. Detected headers: ${rawHeaders.join(', ')}`);
        }
      });

      for (const { cells, rowNumber } of dataRows) {
        const read = (field) => {
          const index = firstIndex(field);
          return index === undefined ? '' : (cells[index] ?? '');
        };
        const subjectMap = new Map();
        wideSubjectColumns.forEach((column) => {
          if (!subjectMap.has(column.subjectName)) {
            subjectMap.set(column.subjectName, {
              first_ca: '',
              second_ca: '',
              exam: '',
              presentColumns: new Set()
            });
          }
          const scores = subjectMap.get(column.subjectName);
          scores[column.scoreType] = cells[column.index] ?? '';
          scores.presentColumns.add(column.scoreType);
        });

        for (const [subjectName, scores] of subjectMap) {
          entries.push({
            rowNumber,
            admissionNumber: read('admission_number'),
            studentName: read('student_name'),
            className: read('class_name'),
            subject: subjectName,
            firstCa: scores.first_ca,
            secondCa: scores.second_ca,
            exam: scores.exam,
            attendance: read('attendance'),
            principalRemark: read('principal_remark'),
            session: read('session') || fallbackMeta.sessionName || '',
            term: read('term') || fallbackMeta.termName || '',
            missingScoreColumns: ['first_ca', 'second_ca', 'exam'].filter((field) => !scores.presentColumns.has(field)),
            sourceRow: cells
          });
        }
      }
    }
  }

  return { entries, errors, headers: rawHeaders };
}

/**
 * Escapes a cell value for standard CSV output.
 */
function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Generates CSV string for template download.
 */
export function generateCsvTemplate({ students = [], subjects = [], includeStudents = true, sessionName = '', termName = '', className = 'JSS 1' }) {
  const headers = [
    'admission_number',
    'student_name',
    'class',
    'subject',
    'first_ca',
    'second_ca',
    'exam',
    'attendance',
    'principal_remark'
  ];

  const lines = [headers.join(',')];

  if (includeStudents && students.length && subjects.length) {
    // Generate pre-populated rows for all students and subjects
    students.forEach((student) => {
      const adm = student.admission_number;
      const name = `${student.first_name || ''} ${student.last_name || ''}`.trim();
      const className = student.class_id?.class_name || student.class_name || '';

      subjects.filter((subject) => subjectSupportsClass(subject, className)).forEach((subject) => {
        const subName = subject.subject_name;
        lines.push([
          escapeCsvCell(adm),
          escapeCsvCell(name),
          escapeCsvCell(className),
          escapeCsvCell(subName),
          '', // first_ca (empty ready to fill)
          '', // second_ca (empty ready to fill)
          '', // exam (empty ready to fill)
          '', // attendance
          ''  // principal_remark
        ].join(','));
      });
    });
  } else {
    const classCodeMatch = String(className).match(/^(JSS|SS)\s*([1-3])$/i);
    const classCode = classCodeMatch ? `${classCodeMatch[1].toUpperCase()}${classCodeMatch[2]}` : 'JSS1';

    subjects.filter((subject) => subjectSupportsClass(subject, className)).forEach((subject) => {
      lines.push([
        `ANA/${classCode}/001`,
        'Sample Student',
        className,
        subject.subject_name,
        '',
        '',
        '',
        '',
        ''
      ].map(escapeCsvCell).join(','));
    });
  }

  return lines.join('\r\n');
}

/**
 * Parse student CSV rows into structured student records.
 * Supports flexible column naming, auto-splitting single "student_name",
 * and optional integrated subject score columns.
 */
export function parseStudentsFromCsv(rawText, fallbackMeta = {}) {
  const rows = parseCsvText(rawText);
  if (!rows.length) {
    throw new Error('The CSV file is empty');
  }

  const rawHeaders = rows[0];
  const headerKeys = rawHeaders.map(normalizeHeaderKey);

  const colToField = {};
  headerKeys.forEach((key, index) => {
    const matched = matchStudentField(key);
    if (matched) colToField[index] = matched;
  });

  // Check if any score columns are present (either row-by-row or wide)
  const scoreColIndices = {};
  headerKeys.forEach((key, index) => {
    const matchedScore = matchKnownField(key);
    if (matchedScore) scoreColIndices[index] = matchedScore;
  });

  const subjectColRegex = /^(.+?)_(?:1st_?ca|first_?ca|ca_?1|2nd_?ca|second_?ca|ca_?2|exam|examination)$/i;
  const wideScoreCols = [];
  headerKeys.forEach((key, index) => {
    const match = key.match(subjectColRegex);
    if (match) {
      const subjectName = match[1].replace(/_/g, ' ').trim();
      let scoreType = 'exam';
      if (/1st|first|ca_?1/i.test(key)) scoreType = 'first_ca';
      else if (/2nd|second|ca_?2/i.test(key)) scoreType = 'second_ca';
      wideScoreCols.push({ index, subjectName, scoreType });
    }
  });

  const students = [];
  const errors = [];

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const rowNum = r + 1;
    if (!row || !row.some((cell) => String(cell).trim().length > 0)) continue;

    const record = {};
    row.forEach((cell, idx) => {
      const f = colToField[idx];
      if (f) record[f] = cell.trim();
    });

    let firstName = record.first_name || '';
    let lastName = record.last_name || '';

    if (!firstName && !lastName && record.student_name) {
      const parts = record.student_name.trim().split(/\s+/);
      firstName = parts[0] || '';
      lastName = parts.slice(1).join(' ') || parts[0] || '';
    }

    if (!firstName && !lastName) {
      errors.push(`Row ${rowNum}: Missing student name`);
      continue;
    }

    let gender = 'Male';
    const rawGender = String(record.gender || '').trim().toLowerCase();
    if (rawGender.startsWith('f') || rawGender === 'girl' || rawGender === 'woman') {
      gender = 'Female';
    } else if (rawGender.startsWith('m') || rawGender === 'boy' || rawGender === 'man') {
      gender = 'Male';
    }

    const className = record.class_name || fallbackMeta.className || '';
    const admissionNumber = record.admission_number || '';

    // Collect optional scores if present on this row
    const scores = [];
    if (wideScoreCols.length > 0) {
      const subMap = {};
      wideScoreCols.forEach((col) => {
        const val = row[col.index];
        if (val !== undefined && val !== '') {
          if (!subMap[col.subjectName]) subMap[col.subjectName] = { firstCa: 0, secondCa: 0, exam: 0 };
          if (col.scoreType === 'first_ca') subMap[col.subjectName].firstCa = Number(val);
          if (col.scoreType === 'second_ca') subMap[col.subjectName].secondCa = Number(val);
          if (col.scoreType === 'exam') subMap[col.subjectName].exam = Number(val);
        }
      });
      for (const [sub, sc] of Object.entries(subMap)) {
        scores.push({ subject: sub, ...sc });
      }
    } else {
      let subject = '';
      let firstCa = 0;
      let secondCa = 0;
      let exam = 0;
      row.forEach((cell, idx) => {
        const sf = scoreColIndices[idx];
        if (sf === 'subject') subject = cell.trim();
        if (sf === 'first_ca' && cell.trim() !== '') firstCa = Number(cell.trim());
        if (sf === 'second_ca' && cell.trim() !== '') secondCa = Number(cell.trim());
        if (sf === 'exam' && cell.trim() !== '') exam = Number(cell.trim());
      });
      if (subject) {
        scores.push({ subject, firstCa, secondCa, exam });
      }
    }

    students.push({
      rowNumber: rowNum,
      firstName,
      lastName,
      fullName: `${firstName} ${lastName}`.trim(),
      className,
      gender,
      admissionNumber,
      dateOfBirth: record.date_of_birth || null,
      parentName: record.parent_name || '',
      parentPhone: record.parent_phone || '',
      parentEmail: record.parent_email || '',
      scores
    });
  }

  return { students, errors };
}

/**
 * Generates sample CSV template string for student bulk upload.
 */
export function generateStudentCsvTemplate({ classes = [], includeSamples = true }) {
  const headers = [
    'first_name',
    'last_name',
    'class',
    'gender',
    'admission_number',
    'parent_phone',
    'parent_email'
  ];

  const lines = [headers.join(',')];

  if (includeSamples) {
    const class1 = classes[0]?.class_name || 'JSS 1';
    const class2 = classes[1]?.class_name || 'JSS 2';

    lines.push([
      'Muhd Bashar',
      'Atofarati',
      class1,
      'Male',
      'ANA/JSS1/001',
      '08012345678',
      'parent1@example.com'
    ].map(escapeCsvCell).join(','));

    lines.push([
      'Yusuf',
      'Abdullahi',
      class1,
      'Male',
      'ANA/JSS1/002',
      '08023456789',
      'parent2@example.com'
    ].map(escapeCsvCell).join(','));

    lines.push([
      'Fatima',
      'Ibrahim',
      class1,
      'Female',
      '', // Leave empty to auto-generate sequential number!
      '08034567890',
      'parent3@example.com'
    ].map(escapeCsvCell).join(','));

    lines.push([
      'Maryam',
      'Aliyu',
      class2,
      'Female',
      '', // Auto-generate for class 2
      '08045678901',
      'parent4@example.com'
    ].map(escapeCsvCell).join(','));
  }

  return lines.join('\r\n');
}
