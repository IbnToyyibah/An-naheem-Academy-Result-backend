import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/annaheem_academy_result';
let connectionError = null;

mongoose.set('bufferCommands', false);

const options = {
  serverSelectionTimeoutMS: 8000,
  socketTimeoutMS: 20000
};

const lookupOptions = {
  timestamps: { createdAt: 'created_at', updatedAt: false },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
};

function idVirtual(schema) {
  schema.virtual('id').get(function getId() {
    return this._id.toString();
  });
}

const userSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, trim: true },
  password: { type: String, required: true },
  role: { type: String, enum: ['admin'], default: 'admin' }
}, lookupOptions);
idVirtual(userSchema);

const classSchema = new mongoose.Schema({
  class_name: { type: String, required: true, unique: true, trim: true }
}, lookupOptions);
idVirtual(classSchema);

const parentSchema = new mongoose.Schema({
  name: { type: String, default: '', trim: true },
  phone: { type: String, default: '' },
  email: { type: String, default: '' },
  password: { type: String, required: true }
}, lookupOptions);
idVirtual(parentSchema);

const studentSchema = new mongoose.Schema({
  admission_number: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    match: [/^ANA\/(?:JSS|SS)[1-3]\/\d{3,}[a-z]?$/i, 'Admission number must look like ANA/JSS1/001 or ANA/JSS2/001']
  },
  first_name: { type: String, required: true, trim: true },
  last_name: { type: String, required: true, trim: true },
  gender: { type: String, enum: ['Male', 'Female'], required: true },
  date_of_birth: { type: Date, default: null },
  class_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Class', required: true },
  parent_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Parent' },
  passport_path: { type: String, default: null },
  /**
   * Date the next academic term begins for this student.
   * Default: 21 September 2026 (UTC).
   */
  next_term_begin: { type: Date, default: new Date('2026-09-21T00:00:00Z') }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
idVirtual(studentSchema);

const subjectSchema = new mongoose.Schema({
  subject_name: { type: String, required: true, unique: true, trim: true },
  class_levels: {
    type: [{ type: String, enum: ['junior', 'senior'] }],
    default: ['junior']
  }
}, lookupOptions);
idVirtual(subjectSchema);

const sessionSchema = new mongoose.Schema({
  session_name: { type: String, required: true, unique: true, trim: true },
  is_current: { type: Boolean, default: false }
}, lookupOptions);
idVirtual(sessionSchema);

const termSchema = new mongoose.Schema({
  term_name: { type: String, required: true, unique: true, trim: true },
  is_current: { type: Boolean, default: false }
}, lookupOptions);
idVirtual(termSchema);

const resultSchema = new mongoose.Schema({
  student_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  subject_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Subject', required: true },
  session_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', required: true },
  term_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', required: true },
  first_ca: { type: String, default: '0' },
  second_ca: { type: String, default: '0' },
  exam: { type: String, default: '0' },
  total: { type: Number, default: 0 },
  grade: { type: String, required: true },
  remark: { type: String, required: true },
  attendance: { type: Number, default: null },
  principal_remark: { type: String, default: null },
  class_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Class', default: null },
  admission_number: { type: String, default: '' },
  student_name: { type: String, default: '' },
  class_name: { type: String, default: '' },
  subject_name: { type: String, default: '' },
  academic_session: { type: String, default: '' },
  term_name: { type: String, default: '' },
  uploaded_by: { type: String, default: null },
  upload_batch_id: { type: String, default: null, index: true }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
resultSchema.index({ student_id: 1, subject_id: 1, session_id: 1, term_id: 1 }, { unique: true });
resultSchema.index({ class_id: 1, subject_id: 1, session_id: 1, term_id: 1 });
idVirtual(resultSchema);

const resultUploadBatchSchema = new mongoose.Schema({
  batch_id: { type: String, required: true, unique: true },
  file_name: { type: String, required: true },
  class_name: { type: String, default: '' },
  session_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', required: true },
  term_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', required: true },
  academic_session: { type: String, required: true },
  term_name: { type: String, required: true },
  uploaded_by: { type: String, required: true },
  status: { type: String, enum: ['uploaded', 'partial', 'rejected', 'rolled_back'], required: true },
  record_count: { type: Number, default: 0, min: 0 },
  uploaded_count: { type: Number, default: 0, min: 0 },
  rejected_count: { type: Number, default: 0, min: 0 },
  duplicate_count: { type: Number, default: 0, min: 0 },
  source_csv: { type: String, required: true },
  validation_report: { type: [mongoose.Schema.Types.Mixed], default: [] },
  imported_records: { type: [mongoose.Schema.Types.Mixed], default: [] },
  result_changes: { type: [mongoose.Schema.Types.Mixed], default: [] },
  rolled_back_at: { type: Date, default: null },
  rolled_back_by: { type: String, default: null }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
resultUploadBatchSchema.index({ created_at: -1 });
idVirtual(resultUploadBatchSchema);

const ebookSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 160 },
  description: { type: String, default: '', trim: true, maxlength: 500 },
  class_name: { type: String, required: true, enum: ['JSS 1', 'JSS 2', 'JSS 3', 'SS 1', 'SS 2', 'SS 3'] },
  subject_name: { type: String, required: true, trim: true },
  file_name: { type: String, required: true },
  file_url: { type: String, required: true },
  file_public_id: { type: String, default: '' },
  file_format: { type: String, enum: ['pdf', 'doc', 'docx', 'png', 'jpg', 'jpeg'], required: true },
  uploaded_by: { type: String, default: '' }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
ebookSchema.index({ class_name: 1, subject_name: 1, created_at: -1 });
idVirtual(ebookSchema);

const activityLogSchema = new mongoose.Schema({
  actor: { type: String, required: true },
  action: { type: String, required: true }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: false },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
idVirtual(activityLogSchema);

const paymentSettingsSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: 'default' },
  default_fee: { type: Number, required: true, default: 1000, min: 0 },
  currency: { type: String, required: true, default: 'NGN', trim: true },
  default_max_uses: { type: Number, required: true, default: 10, min: 0 },
  updated_by: { type: String, default: 'system' }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

const nextTermSettingSchema = new mongoose.Schema({
  key: { type: String, default: 'next_term_start', unique: true },
  value: { type: String, default: '' }
}, lookupOptions);
idVirtual(paymentSettingsSchema);

const resultAvailabilitySchema = new mongoose.Schema({
  session_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', required: true },
  term_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', required: true },
  is_available: { type: Boolean, default: false },
  fee_override: { type: Number, default: null, min: 0 },
  unavailable_message: {
    type: String,
    default: 'Results for this academic session and term are not yet available.'
  },
  updated_by: { type: String, default: 'system' }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
resultAvailabilitySchema.index({ session_id: 1, term_id: 1 }, { unique: true });
idVirtual(resultAvailabilitySchema);

const paymentSchema = new mongoose.Schema({
  reference: { type: String, required: true, unique: true, trim: true },
  student_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  session_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', required: true },
  term_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', required: true },
  gateway: { type: String, enum: ['moniepoint', 'paystack', 'flutterwave', 'manual'], required: true },
  gateway_mode: { type: String, enum: ['live', 'test', 'sandbox', 'manual'], default: 'live' },
  student_name: { type: String, default: '' },
  admission_number: { type: String, default: '' },
  bank_name: { type: String, default: '' },
  account_name: { type: String, default: '' },
  account_number: { type: String, default: '' },
  amount: { type: Number, required: true, min: 0 },
  currency: { type: String, required: true, default: 'NGN', trim: true },
  payer_email: { type: String, default: '', trim: true },
  payer_phone: { type: String, default: '', trim: true },
  status: { type: String, enum: ['pending', 'success', 'failed', 'abandoned', 'reversed', 'expired'], default: 'pending' },
  gateway_transaction_id: { type: String, default: null },
  transaction_reference: { type: String, default: null, trim: true },
  gateway_reference: { type: String, default: null },
  authorization_url: { type: String, default: null },
  gateway_channel: { type: String, default: null },
  gateway_response: { type: String, default: null },
  gateway_metadata: { type: mongoose.Schema.Types.Mixed, default: null },
  paid_at: { type: Date, default: null },
  verified_at: { type: Date, default: null },
  verified_by: { type: String, default: null },
  reversed_at: { type: Date, default: null },
  reversed_by: { type: String, default: null },
  test_checkout_token: { type: String, default: null },
  test_authorized_at: { type: Date, default: null },
  status_token_hash: { type: String, default: null, select: false },
  expires_at: { type: Date, default: null },
  notes: { type: String, default: '' }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
paymentSchema.index(
  { student_id: 1, session_id: 1, term_id: 1 },
  { unique: true, partialFilterExpression: { status: 'success' } }
);
paymentSchema.index(
  { student_id: 1, session_id: 1, term_id: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } }
);
paymentSchema.index({ status: 1, created_at: -1 });
paymentSchema.index(
  { transaction_reference: 1 },
  { unique: true, partialFilterExpression: { transaction_reference: { $type: 'string' } } }
);
idVirtual(paymentSchema);

const resultAccessTokenSchema = new mongoose.Schema({
  token_hash: { type: String, required: true, unique: true },
  student_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  payment_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment', required: true, unique: true },
  session_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', required: true },
  term_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', required: true },
  status: { type: String, enum: ['active', 'used', 'revoked', 'expired'], default: 'active' },
  expires_at: { type: Date, required: true },
  used_at: { type: Date, default: null }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
resultAccessTokenSchema.index({ student_id: 1, session_id: 1, term_id: 1, status: 1 });
idVirtual(resultAccessTokenSchema);

const accessCodeSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true },
  student_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  payment_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment', required: true },
  session_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', required: true },
  term_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', required: true },
  source: { type: String, enum: ['payment', 'admin_manual'], default: 'payment' },
  status: { type: String, enum: ['active', 'revoked', 'expired'], default: 'active' },
  max_uses: { type: Number, default: 10, min: 0 },
  usage_count: { type: Number, default: 0, min: 0 },
  last_used_at: { type: Date, default: null },
  delivered_to_email: { type: String, default: '' },
  delivered_to_phone: { type: String, default: '' },
  delivery_status: { type: String, default: 'pending' },
  delivery_detail: { type: String, default: '' },
  generated_by: { type: String, default: 'system' },
  revoked_at: { type: Date, default: null },
  revoked_by: { type: String, default: null },
  revoke_reason: { type: String, default: '' }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
accessCodeSchema.index({ payment_id: 1 }, { unique: true });
accessCodeSchema.index({ student_id: 1, session_id: 1, term_id: 1, status: 1 });
idVirtual(accessCodeSchema);

const classAccessCodeSchema = new mongoose.Schema({
  token_hash: { type: String, required: true, unique: true },
  class_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Class', required: true },
  session_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', required: true },
  term_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', required: true },
  status: { type: String, enum: ['active', 'revoked', 'expired'], default: 'active' },
  usage_count: { type: Number, default: 0, min: 0 },
  last_used_at: { type: Date, default: null },
  generated_by: { type: String, default: 'admin' },
  revoked_at: { type: Date, default: null },
  revoked_by: { type: String, default: null },
  revoke_reason: { type: String, default: '' }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
classAccessCodeSchema.index(
  { class_id: 1, session_id: 1, term_id: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } }
);
idVirtual(classAccessCodeSchema);

const accessCodeUsageSchema = new mongoose.Schema({
  access_code_id: { type: mongoose.Schema.Types.ObjectId, ref: 'AccessCode', default: null },
  class_access_code_id: { type: mongoose.Schema.Types.ObjectId, ref: 'ClassAccessCode', default: null },
  code_entered: { type: String, required: true, trim: true },
  student_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', default: null },
  admission_number: { type: String, default: '', trim: true },
  session_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', default: null },
  term_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', default: null },
  outcome: { type: String, enum: ['success', 'denied'], required: true },
  reason: { type: String, default: '' },
  channel: { type: String, enum: ['public_portal', 'parent_portal'], default: 'public_portal' },
  ip_address: { type: String, default: '' },
  user_agent: { type: String, default: '' }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: false },
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});
accessCodeUsageSchema.index({ created_at: -1 });
accessCodeUsageSchema.index({ access_code_id: 1, created_at: -1 });
idVirtual(accessCodeUsageSchema);

export const User = mongoose.model('User', userSchema);
export const Class = mongoose.model('Class', classSchema);
export const Parent = mongoose.model('Parent', parentSchema);
export const Student = mongoose.model('Student', studentSchema);
export const Subject = mongoose.model('Subject', subjectSchema);
export const Session = mongoose.model('Session', sessionSchema);
export const Term = mongoose.model('Term', termSchema);
export const Result = mongoose.model('Result', resultSchema);
export const ResultUploadBatch = mongoose.model('ResultUploadBatch', resultUploadBatchSchema);
export const Ebook = mongoose.model('Ebook', ebookSchema);
export const ActivityLog = mongoose.model('ActivityLog', activityLogSchema);
export const PaymentSettings = mongoose.model('PaymentSettings', paymentSettingsSchema);
export const NextTermSetting = mongoose.model('NextTermSetting', nextTermSettingSchema);
export const ResultAvailability = mongoose.model('ResultAvailability', resultAvailabilitySchema);
export const Payment = mongoose.model('Payment', paymentSchema);
export const ResultAccessToken = mongoose.model('ResultAccessToken', resultAccessTokenSchema);
export const AccessCode = mongoose.model('AccessCode', accessCodeSchema);
export const ClassAccessCode = mongoose.model('ClassAccessCode', classAccessCodeSchema);
export const AccessCodeUsage = mongoose.model('AccessCodeUsage', accessCodeUsageSchema);

export function serialize(doc) {
  if (!doc) return null;
  const value = typeof doc.toObject === 'function' ? doc.toObject({ virtuals: true }) : doc;
  const { _id, __v, ...rest } = value;
  return { ...rest, id: value.id || _id?.toString() };
}

export function serializeMany(docs) {
  return docs.map(serialize);
}

export async function seedLookups() {
  const juniorSubjects = [
    'Mathematics',
    'English Language',
    'Intermediate Science',
    'Social and Citizenship Education',
    'Business Studies',
    'Agricultural Science',
    'Digital Technology',
    'Physical and Health Education',
    'Home Economics'
  ];
  const seniorSubjects = [
    'English Language',
    'Mathematics',
    'Biology',
    'Chemistry',
    'Physics',
    'Further Mathematics',
    'Agricultural Science',
    'Commerce',
    'Accounting',
    'Economics',
    'Financial Accounting',
    'Marketing',
    'Literature in English',
    'Government',
    'Yoruba'
  ];
  const subjectLevels = new Map();
  juniorSubjects.forEach((name) => subjectLevels.set(name, ['junior']));
  seniorSubjects.forEach((name) => {
    const levels = subjectLevels.get(name) || [];
    subjectLevels.set(name, [...levels, 'senior']);
  });

  await Subject.updateMany(
    { class_levels: { $exists: false } },
    { $set: { class_levels: ['junior'] } }
  );

  await Promise.all([
    Session.updateMany({}, { $set: { is_current: false } }),
    Term.updateMany({}, { $set: { is_current: false } })
  ]);

  await Promise.all([
    ...['JSS 1', 'JSS 2', 'JSS 3', 'SS 1', 'SS 2', 'SS 3'].map((class_name) =>
      Class.updateOne({ class_name }, { $setOnInsert: { class_name } }, { upsert: true })
    ),
    ...subjectLevels.entries().map(([subject_name, class_levels]) =>
      Subject.updateOne(
        { subject_name },
        { $set: { class_levels }, $setOnInsert: { subject_name } },
        { upsert: true }
      )
    ),
    Session.updateOne(
      { session_name: '2025/2026' },
      { $setOnInsert: { session_name: '2025/2026' }, $set: { is_current: false } },
      { upsert: true }
    ),
    Session.updateOne(
      { session_name: '2026/2027' },
      { $setOnInsert: { session_name: '2026/2027' }, $set: { is_current: true } },
      { upsert: true }
    ),
    ...['First Term', 'Second Term', 'Third Term'].map((term_name) =>
      Term.updateOne(
        { term_name },
        {
          $setOnInsert: { term_name },
          $set: { is_current: term_name === 'First Term' }
        },
        { upsert: true }
      )
    )
  ]);

  const adminPassword = await bcrypt.hash('admin123', 12);
  await User.updateOne(
    { email: 'admin' },
    { $set: { email: 'admin', password: adminPassword, role: 'admin' } },
    { upsert: true }
  );

  await PaymentSettings.updateOne(
    { key: 'default' },
    {
      $setOnInsert: {
        key: 'default',
        default_fee: 1000,
        currency: 'NGN',
        default_max_uses: 10,
        updated_by: 'system'
      }
    },
    { upsert: true }
  );

  const [currentSession, currentTerm] = await Promise.all([
    Session.findOne({ is_current: true }),
    Term.findOne({ is_current: true })
  ]);
  if (currentSession && currentTerm) {
    await ResultAvailability.updateOne(
      { session_id: currentSession._id, term_id: currentTerm._id },
      {
        $setOnInsert: {
          session_id: currentSession._id,
          term_id: currentTerm._id,
          is_available: true,
          fee_override: null,
          unavailable_message: 'Results for this academic session and term are not yet available.',
          updated_by: 'system'
        }
      },
      { upsert: true }
    );
  }
}

export async function connectDb({ seed = true } = {}) {
  try {
    connectionError = null;
    await mongoose.connect(mongoUri, options);
    if (seed) await seedLookups();
    console.log(`MongoDB connected: ${mongoose.connection.name}`);
  } catch (error) {
    connectionError = error;
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect().catch(() => { });
    }
    throw new Error(
      `MongoDB connection failed. Set MONGODB_URI in backend/.env or start local MongoDB. ${error.message}`
    );
  }
}

export function isDbConnected() {
  return mongoose.connection.readyState === 1;
}

export function getDbConnectionError() {
  return connectionError;
}

export const pool = {
  async end() {
    await mongoose.connection.close();
  }
};
