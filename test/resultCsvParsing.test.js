import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResultsFromCsv } from '../src/utils/csv.js';
import { validateRawScoreFields } from '../src/utils/resultCsvImport.js';

test('row-format result parsing preserves names and score strings exactly', () => {
  const csv = [
    'admission_number,student_name,class,subject,first_ca,second_ca,exam',
    'ANA/JSS3/001," Ada  Student ",JSS 3,English Language,05,00,007'
  ].join('\r\n');

  const { entries, errors } = parseResultsFromCsv(csv);

  assert.deepEqual(errors, []);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].studentName, ' Ada  Student ');
  assert.equal(entries[0].admissionNumber, 'ANA/JSS3/001');
  assert.equal(entries[0].subject, 'English Language');
  assert.equal(entries[0].firstCa, '05');
  assert.equal(entries[0].secondCa, '00');
  assert.equal(entries[0].exam, '007');
});

test('blank scores remain blank instead of becoming zero', () => {
  const csv = [
    'admission_number,student_name,class,subject,first_ca,second_ca,exam',
    'ANA/JSS3/001,Student Name,JSS 3,Mathematics,,0,'
  ].join('\n');

  const { entries } = parseResultsFromCsv(csv);

  assert.equal(entries[0].firstCa, '');
  assert.equal(entries[0].secondCa, '0');
  assert.equal(entries[0].exam, '');
});

test('wide-format parsing preserves textual scores and identifies missing score columns', () => {
  const csv = [
    'admission_number,student_name,class,Mathematics_1st_CA,Mathematics_Exam',
    'ANA/JSS3/001,Student Name,JSS 3,05,060'
  ].join('\n');

  const { entries } = parseResultsFromCsv(csv);

  assert.equal(entries.length, 1);
  assert.equal(entries[0].subject, 'Mathematics');
  assert.equal(entries[0].firstCa, '05');
  assert.equal(entries[0].secondCa, '');
  assert.equal(entries[0].exam, '060');
  assert.deepEqual(entries[0].missingScoreColumns, ['second_ca']);
});

test('unsupported headers are reported with all detected column names', () => {
  const { entries, errors } = parseResultsFromCsv('admission_no,learner,score\n001,Ada,8');

  assert.deepEqual(entries, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /admission_no, learner, score/);
});

test('score validation preserves raw strings while preparing numbers for confirmed calculations', () => {
  const entry = {
    firstCa: '05',
    secondCa: '00',
    exam: '060',
    attendance: '',
    missingScoreColumns: []
  };

  const result = validateRawScoreFields(entry);

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.numericScores, { firstCa: 5, secondCa: 0, exam: 60 });
  assert.equal(entry.firstCa, '05');
  assert.equal(entry.secondCa, '00');
  assert.equal(entry.exam, '060');
});

test('missing and out-of-range scores are reported without filling or clamping values', () => {
  const result = validateRawScoreFields({
    firstCa: '',
    secondCa: '21',
    exam: 'not-a-score',
    attendance: '',
    missingScoreColumns: []
  });

  assert.deepEqual(result.errors.map(({ code }) => code), [
    'missing',
    'score_out_of_range',
    'invalid_score'
  ]);
  assert.deepEqual(result.numericScores, {});
});
