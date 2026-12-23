const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const multer = require('multer');
const XLSX = require('xlsx');
const { PDFParse } = require('pdf-parse');

const ExamPaper = require('../models/ExamPaper');
const ExamCandidate = require('../models/ExamCandidate');
const StudentFee = require('../models/StudentFee');
const Student = require('../models/Student');
const Admission = require('../models/Admission');
const CompetitionApplication = require('../models/CompetitionApplication');
const { formatDobPassword } = require('../utils/examHelpers');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
});

const sanitizeText = (v) => (v === undefined || v === null ? '' : String(v).trim());
const hasDevanagari = (str = '') => /[\u0900-\u097F]/.test(str);

function parseCorrectAnswerIndex(val, options = []) {
  const s = sanitizeText(val).toUpperCase().replace(/[().\s]/g, '');
  if (s === 'A' || s === '1' || s === 'अ' || s === 'क') return 0;
  if (s === 'B' || s === '2' || s === 'ब' || s === 'ख') return 1;
  if (s === 'C' || s === '3' || s === 'स' || s === 'ग') return 2;
  if (s === 'D' || s === '4' || s === 'द' || s === 'घ') return 3;

  const num = Number(val);
  if (!Number.isNaN(num) && num >= 0 && num <= 3 && sanitizeText(val) === String(num)) {
    return num;
  }

  const rawLower = sanitizeText(val).toLowerCase();
  if (rawLower && Array.isArray(options)) {
    const idx = options.findIndex((o) => sanitizeText(o).toLowerCase() === rawLower);
    if (idx >= 0 && idx <= 3) return idx;
  }
  return 0;
}

function normalizeQuestionPayload(q = {}, defaultMarks = 1) {
  const optionsEn = Array.isArray(q.optionsEn)
    ? [0, 1, 2, 3].map((i) => sanitizeText(q.optionsEn[i]))
    : [
        sanitizeText(q.optionAEn ?? q.optionA),
        sanitizeText(q.optionBEn ?? q.optionB),
        sanitizeText(q.optionCEn ?? q.optionC),
        sanitizeText(q.optionDEn ?? q.optionD)
      ];

  const optionsHi = Array.isArray(q.optionsHi)
    ? [0, 1, 2, 3].map((i) => sanitizeText(q.optionsHi[i]))
    : [
        sanitizeText(q.optionAHi),
        sanitizeText(q.optionBHi),
        sanitizeText(q.optionCHi),
        sanitizeText(q.optionDHi)
      ];

  const qEn = sanitizeText(q.questionEn ?? q.q ?? q.question);
  const qHi = sanitizeText(q.questionHi);

  return {
    questionEn: qEn,
    questionHi: qHi,
    optionsEn,
    optionsHi,
    correctAnswer: parseCorrectAnswerIndex(q.correctAnswer, optionsEn),
    marks: Math.max(0, Number(q.marks) || defaultMarks)
  };
}

function formatSafeCandidate(candidate) {
  if (!candidate) return null;
  return {
    _id: candidate._id,
    registrationNumber: candidate.registrationNumber,
    loginId: candidate.loginId,
    studentName: candidate.studentName,
    fatherName: candidate.fatherName || '',
    dob: candidate.dob || '',
    course: candidate.course || '',
    photo: candidate.photo || '',
    phone: candidate.phone || '',
    permissionGranted: Boolean(candidate.permissionGranted),
    examStatus: candidate.examStatus,
    startedAt: candidate.startedAt,
    submittedAt: candidate.submittedAt
  };
}

function splitBilingualLine(text = '') {
  const trimmed = sanitizeText(text);
  if (!trimmed) return { en: '', hi: '' };

  if (trimmed.includes(' / ')) {
    const parts = trimmed.split(' / ');
    const hiParts = parts.filter((p) => hasDevanagari(p));
    const enParts = parts.filter((p) => !hasDevanagari(p));
    if (hiParts.length > 0 && enParts.length > 0) {
      return { en: enParts.join(' / ').trim(), hi: hiParts.join(' / ').trim() };
    }
  }

  if (hasDevanagari(trimmed)) {
    return { en: '', hi: trimmed };
  }
  return { en: trimmed, hi: '' };
}

function parseMcqsFromText(rawText = '') {
  const lines = String(rawText || '')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const questions = [];
  const answerKeyMap = {};
  let inAnswerKey = false;
  let current = null;
  let lastOptionIdx = -1;

  const flushCurrent = () => {
    if (!current) return;
    const hasQ = Boolean(current.questionEn || current.questionHi);
    const hasOpts = current.optionsEn.some(Boolean) || current.optionsHi.some(Boolean);
    if (hasQ && hasOpts) {
      questions.push({
        num: current.num,
        questionEn: current.questionEn.trim(),
        questionHi: current.questionHi.trim(),
        optionsEn: current.optionsEn.map((s) => s.trim()),
        optionsHi: current.optionsHi.map((s) => s.trim()),
        correctAnswer: current.correctAnswer ?? 0,
        marks: 1
      });
    }
    current = null;
    lastOptionIdx = -1;
  };

  const qStartRegex = /^(?:Q\.?\s*|Que\.?\s*|प्रश्न\s*|प्र\.?\s*)?(\d{1,3})\s*[.):\-]\s+(.+)/i;
  const ansRegex = /^(?:Ans(?:wer)?|Correct(?:\s*Answer)?|Key|उत्तर|सही\s*उत्तर)\s*[:\-]?\s*\(?([A-Da-d1-4])\)?/i;
  const inlineOptsRegex = /(?:^|\s)\(?([A-Da-d])\)?[.)\]:]\s*/g;
  const sectionNoiseRegex = /^(?:Computer Fundamental|MS Word|MS Excel|MS PowerPoint|Photoshop|CorelDRAW|Tally|HTML)$/i;

  const pushQuestionText = (target, textLine) => {
    const { en, hi } = splitBilingualLine(textLine);
    if (en) target.questionEn = target.questionEn ? `${target.questionEn} ${en}` : en;
    if (hi) target.questionHi = target.questionHi ? `${target.questionHi} ${hi}` : hi;
  };

  const assignOptionText = (target, optIdx, textVal) => {
    const hasTick = /[✓✔]/.test(textVal);
    let clean = textVal.replace(/[✓✔]/g, '').trim();
    const ansMatch = clean.match(/(?:Ans(?:wer)?|उत्तर)\s*[:\-]?\s*\(?([A-Da-d1-4])\)?/i);
    if (ansMatch) {
      target.correctAnswer = parseCorrectAnswerIndex(ansMatch[1]);
      clean = clean.replace(/(?:Ans(?:wer)?|उत्तर)\s*[:\-]?\s*\(?([A-Da-d1-4])\)?.*$/i, '').trim();
    } else if (hasTick) {
      target.correctAnswer = optIdx;
    }
    const { en, hi } = splitBilingualLine(clean);
    if (en) target.optionsEn[optIdx] = target.optionsEn[optIdx] ? `${target.optionsEn[optIdx]} ${en}` : en;
    if (hi) target.optionsHi[optIdx] = target.optionsHi[optIdx] ? `${target.optionsHi[optIdx]} ${hi}` : hi;
  };

  for (const line of lines) {
    if (/^--\s*\d+\s+of\s+\d+\s*--$/i.test(line)) continue;
    if (sectionNoiseRegex.test(line)) continue;

    if (/^Answer Key/i.test(line)) {
      flushCurrent();
      inAnswerKey = true;
      continue;
    }

    const keyPairs = [...line.matchAll(/\b(\d{1,3})\s*-\s*([A-Da-d])\b/g)];
    if (inAnswerKey || keyPairs.length >= 3) {
      for (const kp of keyPairs) {
        answerKeyMap[Number(kp[1])] = parseCorrectAnswerIndex(kp[2]);
      }
      continue;
    }

    // Check standalone Answer line
    const standaloneAns = line.match(ansRegex);
    if (standaloneAns && current) {
      current.correctAnswer = parseCorrectAnswerIndex(standaloneAns[1]);
      continue;
    }

    // Check Question start
    const qMatch = line.match(qStartRegex);
    if (qMatch) {
      const rest = qMatch[2];
      const looksLikeSubOption = current && current.optionsEn.every((o, idx) => idx === 0 || !o) && /^[1-4]\s*[.)]/.test(line);
      if (!looksLikeSubOption) {
        flushCurrent();
        current = {
          num: Number(qMatch[1]),
          questionEn: '',
          questionHi: '',
          optionsEn: ['', '', '', ''],
          optionsHi: ['', '', '', ''],
          correctAnswer: 0
        };
        pushQuestionText(current, rest);
        continue;
      }
    }

    if (!current) continue;

    // Check inline options e.g. "(A) RAM (B) ROM" or single-line "(A) Central Processing Unit ✓"
    const optMatches = [...line.matchAll(inlineOptsRegex)];
    if (optMatches.length >= 2 || (optMatches.length === 1 && optMatches[0].index === 0)) {
      for (let i = 0; i < optMatches.length; i++) {
        const letter = optMatches[i][1].toUpperCase();
        const optIdx = ['A', 'B', 'C', 'D'].indexOf(letter);
        const startPos = optMatches[i].index + optMatches[i][0].length;
        const endPos = i + 1 < optMatches.length ? optMatches[i + 1].index : line.length;
        const slice = line.slice(startPos, endPos).trim();
        if (optIdx >= 0) {
          assignOptionText(current, optIdx, slice);
          lastOptionIdx = optIdx;
        }
      }
      continue;
    }

    // Continuation line (e.g., Hindi translation line right under question or under option)
    if (lastOptionIdx >= 0) {
      assignOptionText(current, lastOptionIdx, line);
    } else {
      pushQuestionText(current, line);
    }
  }

  flushCurrent();
  return questions.map(({ num, questionEn, questionHi, optionsEn, optionsHi, correctAnswer, marks }) => ({
    questionEn,
    questionHi,
    optionsEn,
    optionsHi,
    correctAnswer: answerKeyMap[num] !== undefined ? answerKeyMap[num] : correctAnswer,
    marks
  }));
}

async function resolvePaperForCandidate(candidate) {
  if (candidate?.examPaperId) {
    const p = await ExamPaper.findById(candidate.examPaperId);
    if (p) return p;
  }
  return ExamPaper.findOne({ isActive: true }).sort({ createdAt: -1 });
}

// =========================================================
// 1. EXAM PAPERS & QUESTION FEEDING (ADMIN)
// =========================================================
router.get('/papers', async (req, res) => {
  try {
    const papers = await ExamPaper.find().sort({ createdAt: -1 });
    res.json(papers);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch exam papers', error: err.message });
  }
});

router.get('/papers/:id', async (req, res) => {
  try {
    const paper = await ExamPaper.findById(req.params.id);
    if (!paper) return res.status(404).json({ message: 'Exam paper not found' });
    res.json(paper);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load exam paper', error: err.message });
  }
});

router.post('/papers', async (req, res) => {
  try {
    const {
      title,
      course = 'All Courses',
      session = '2026-2027',
      durationMinutes = 90,
      totalQuestionsTarget = 100,
      marksPerQuestion = 1,
      isManagerApproved = true,
      isActive = true,
      instructions,
      questions = []
    } = req.body || {};

    if (!sanitizeText(title)) {
      return res.status(400).json({ message: 'Exam paper title is required' });
    }

    const cleanQuestions = Array.isArray(questions)
      ? questions
          .map((q) => normalizeQuestionPayload(q, marksPerQuestion))
          .filter((q) => q.questionEn || q.questionHi)
      : [];

    const paper = await ExamPaper.create({
      title: sanitizeText(title),
      course: sanitizeText(course) || 'All Courses',
      session: sanitizeText(session) || '2026-2027',
      durationMinutes: Math.max(1, Number(durationMinutes) || 90),
      totalQuestionsTarget: Math.max(1, Number(totalQuestionsTarget) || 100),
      marksPerQuestion: Math.max(0, Number(marksPerQuestion) || 1),
      isManagerApproved: Boolean(isManagerApproved),
      isActive: Boolean(isActive),
      instructions: instructions !== undefined ? String(instructions) : undefined,
      questions: cleanQuestions
    });

    res.status(201).json(paper);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to create exam paper' });
  }
});

router.put('/papers/:id', async (req, res) => {
  try {
    const paper = await ExamPaper.findById(req.params.id);
    if (!paper) return res.status(404).json({ message: 'Exam paper not found' });

    const {
      title,
      course,
      session,
      durationMinutes,
      totalQuestionsTarget,
      marksPerQuestion,
      isManagerApproved,
      isActive,
      instructions
    } = req.body || {};

    if (title !== undefined) paper.title = sanitizeText(title);
    if (course !== undefined) paper.course = sanitizeText(course);
    if (session !== undefined) paper.session = sanitizeText(session);
    if (durationMinutes !== undefined) paper.durationMinutes = Math.max(1, Number(durationMinutes) || 90);
    if (totalQuestionsTarget !== undefined) paper.totalQuestionsTarget = Math.max(1, Number(totalQuestionsTarget) || 100);
    if (marksPerQuestion !== undefined) paper.marksPerQuestion = Math.max(0, Number(marksPerQuestion) || 1);
    if (isManagerApproved !== undefined) paper.isManagerApproved = Boolean(isManagerApproved);
    if (isActive !== undefined) paper.isActive = Boolean(isActive);
    if (instructions !== undefined) paper.instructions = String(instructions);

    await paper.save();
    res.json(paper);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to update exam paper' });
  }
});

router.patch('/papers/:id/manager-approval', async (req, res) => {
  try {
    const paper = await ExamPaper.findById(req.params.id);
    if (!paper) return res.status(404).json({ message: 'Exam paper not found' });
    paper.isManagerApproved =
      req.body?.isManagerApproved !== undefined ? Boolean(req.body.isManagerApproved) : !paper.isManagerApproved;
    await paper.save();
    res.json(paper);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete('/papers/:id', async (req, res) => {
  try {
    const deleted = await ExamPaper.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Exam paper not found' });
    res.json({ message: 'Exam paper deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Add single or bulk questions to a paper
router.post('/papers/:id/questions', async (req, res) => {
  try {
    const paper = await ExamPaper.findById(req.params.id);
    if (!paper) return res.status(404).json({ message: 'Exam paper not found' });

    const { question, questions, replaceExisting = false } = req.body || {};
    const list = Array.isArray(questions) ? questions : question ? [question] : [];
    const normalized = list
      .map((q) => normalizeQuestionPayload(q, paper.marksPerQuestion || 1))
      .filter((q) => q.questionEn || q.questionHi);

    if (normalized.length === 0) {
      return res.status(400).json({ message: 'No valid questions provided' });
    }

    if (replaceExisting) {
      paper.questions = normalized;
    } else {
      paper.questions.push(...normalized);
    }

    await paper.save();
    res.json(paper);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to add questions' });
  }
});

router.put('/papers/:id/questions/:qId', async (req, res) => {
  try {
    const paper = await ExamPaper.findById(req.params.id);
    if (!paper) return res.status(404).json({ message: 'Exam paper not found' });

    const sub = paper.questions.id(req.params.qId);
    if (!sub) return res.status(404).json({ message: 'Question not found' });

    const clean = normalizeQuestionPayload(req.body, paper.marksPerQuestion || 1);
    sub.questionEn = clean.questionEn;
    sub.questionHi = clean.questionHi;
    sub.optionsEn = clean.optionsEn;
    sub.optionsHi = clean.optionsHi;
    sub.correctAnswer = clean.correctAnswer;
    sub.marks = clean.marks;

    await paper.save();
    res.json(paper);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete('/papers/:id/questions/:qId', async (req, res) => {
  try {
    const paper = await ExamPaper.findById(req.params.id);
    if (!paper) return res.status(404).json({ message: 'Exam paper not found' });
    paper.questions.pull({ _id: req.params.qId });
    await paper.save();
    res.json(paper);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete('/papers/:id/questions', async (req, res) => {
  try {
    const paper = await ExamPaper.findById(req.params.id);
    if (!paper) return res.status(404).json({ message: 'Exam paper not found' });
    paper.questions = [];
    await paper.save();
    res.json(paper);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// =========================================================
// 2. SAMPLE EXCEL TEMPLATE & EXCEL / PDF QUESTION PARSERS
// =========================================================
router.get('/sample-excel', (req, res) => {
  try {
    const sampleRows = [
      {
        'Question (English)': 'What is the full form of CPU?',
        'Question (Hindi)': 'CPU का पूरा नाम क्या है?',
        'Option A (EN)': 'Central Processing Unit',
        'Option A (HI)': 'सेंट्रल प्रोसेसिंग यूनिट',
        'Option B (EN)': 'Control Program Unit',
        'Option B (HI)': 'कंट्रोल प्रोग्राम यूनिट',
        'Option C (EN)': 'Central Print Unit',
        'Option C (HI)': 'सेंट्रल प्रिंट यूनिट',
        'Option D (EN)': 'Computer Power Unit',
        'Option D (HI)': 'कंप्यूटर पावर यूनिट',
        'Correct Answer': 'A',
        Marks: 1
      },
      {
        'Question (English)': 'Which key is used to copy selected text in Windows?',
        'Question (Hindi)': 'Windows में चुने हुए टेक्स्ट को कॉपी करने के लिए किस शॉर्टकट कुंजी का उपयोग किया जाता है?',
        'Option A (EN)': 'Ctrl + V',
        'Option A (HI)': 'Ctrl + V',
        'Option B (EN)': 'Ctrl + C',
        'Option B (HI)': 'Ctrl + C',
        'Option C (EN)': 'Ctrl + X',
        'Option C (HI)': 'Ctrl + X',
        'Option D (EN)': 'Ctrl + Z',
        'Option D (HI)': 'Ctrl + Z',
        'Correct Answer': 'B',
        Marks: 1
      }
    ];

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(sampleRows);
    XLSX.utils.book_append_sheet(wb, ws, 'Questions');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="NIICT_Exam_Questions_Template.xlsx"');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ message: 'Failed to generate Excel template', error: err.message });
  }
});

router.post('/parse-excel', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'Please upload an Excel or CSV file' });

    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const firstSheetName = wb.SheetNames[0];
    if (!firstSheetName) return res.status(400).json({ message: 'Excel file has no sheets' });

    const rows = XLSX.utils.sheet_to_json(wb.Sheets[firstSheetName], { defval: '' });
    const parsed = [];

    const pickField = (rowMap, candidates) => {
      for (const c of candidates) {
        if (rowMap[c] !== undefined && sanitizeText(rowMap[c]) !== '') {
          return sanitizeText(rowMap[c]);
        }
      }
      return '';
    };

    for (const rawRow of rows) {
      const normalizedMap = {};
      for (const [k, v] of Object.entries(rawRow)) {
        normalizedMap[String(k).trim().toLowerCase()] = v;
      }

      const qEn = pickField(normalizedMap, [
        'question (english)', 'question (en)', 'questionen', 'question_en', 'english question', 'question', 'q', 'ques'
      ]);
      const qHi = pickField(normalizedMap, [
        'question (hindi)', 'question (hi)', 'questionhi', 'question_hi', 'hindi question', 'प्रश्न', 'hindi'
      ]);

      const optAEn = pickField(normalizedMap, ['option a (en)', 'option a (english)', 'optionaen', 'option_a_en', 'option a', 'opt a', 'a']);
      const optBEn = pickField(normalizedMap, ['option b (en)', 'option b (english)', 'optionben', 'option_b_en', 'option b', 'opt b', 'b']);
      const optCEn = pickField(normalizedMap, ['option c (en)', 'option c (english)', 'optioncen', 'option_c_en', 'option c', 'opt c', 'c']);
      const optDEn = pickField(normalizedMap, ['option d (en)', 'option d (english)', 'optionden', 'option_d_en', 'option d', 'opt d', 'd']);

      const optAHi = pickField(normalizedMap, ['option a (hi)', 'option a (hindi)', 'optionahi', 'option_a_hi', 'hindi a', 'विकल्प a']);
      const optBHi = pickField(normalizedMap, ['option b (hi)', 'option b (hindi)', 'optionbhi', 'option_b_hi', 'hindi b', 'विकल्प b']);
      const optCHi = pickField(normalizedMap, ['option c (hi)', 'option c (hindi)', 'optionchi', 'option_c_hi', 'hindi c', 'विकल्प c']);
      const optDHi = pickField(normalizedMap, ['option d (hi)', 'option d (hindi)', 'optiondhi', 'option_d_hi', 'hindi d', 'विकल्प d']);

      const ansRaw = pickField(normalizedMap, ['correct answer', 'correctanswer', 'correct', 'answer', 'ans', 'उत्तर']);
      const marksRaw = pickField(normalizedMap, ['marks', 'mark', 'अंक']);

      if (!qEn && !qHi) continue;

      const optionsEn = [optAEn, optBEn, optCEn, optDEn];
      const optionsHi = [optAHi, optBHi, optCHi, optDHi];
      parsed.push({
        questionEn: qEn,
        questionHi: qHi,
        optionsEn,
        optionsHi,
        correctAnswer: parseCorrectAnswerIndex(ansRaw, optionsEn),
        marks: Math.max(0, Number(marksRaw) || 1)
      });
    }

    res.json({
      questions: parsed,
      totalParsed: parsed.length
    });
  } catch (err) {
    console.error('Parse Excel error:', err);
    res.status(400).json({ message: err.message || 'Failed to parse Excel file' });
  }
});

router.post('/parse-pdf', upload.single('file'), async (req, res) => {
  let parser = null;
  try {
    if (!req.file) return res.status(400).json({ message: 'Please upload a PDF file' });

    parser = new PDFParse({ data: req.file.buffer });
    const result = await parser.getText();
    const rawText = typeof result === 'string' ? result : (result?.text || '');
    const parsed = parseMcqsFromText(rawText);

    res.json({
      questions: parsed,
      totalParsed: parsed.length,
      rawTextPreview: rawText.slice(0, 3000)
    });
  } catch (err) {
    console.error('Parse PDF error:', err);
    res.status(400).json({ message: err.message || 'Failed to parse PDF file' });
  } finally {
    if (parser && typeof parser.destroy === 'function') {
      await parser.destroy().catch(() => {});
    }
  }
});

// =========================================================
// 3. EXAM CANDIDATES, ID/PASSWORD & CENTER MANAGER PERMISSION
// =========================================================
router.get('/candidates', async (req, res) => {
  try {
    const { search = '', examPaperId = '', status = '' } = req.query;
    const query = {};
    if (examPaperId && examPaperId !== 'All' && mongoose.Types.ObjectId.isValid(examPaperId)) {
      query.examPaperId = examPaperId;
    }
    if (status && status !== 'All') {
      query.examStatus = status;
    }
    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { registrationNumber: rx },
        { loginId: rx },
        { studentName: rx },
        { fatherName: rx },
        { course: rx },
        { phone: rx }
      ];
    }

    const candidates = await ExamCandidate.find(query)
      .populate('examPaperId', 'title course durationMinutes totalQuestionsTarget isManagerApproved')
      .sort({ createdAt: -1 });
    res.json(candidates);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load exam candidates', error: err.message });
  }
});

router.get('/import-sources', async (req, res) => {
  try {
    const [feeStudents, franchiseStudents, admissions, competitions, existingCandidates] = await Promise.all([
      StudentFee.find().sort({ createdAt: -1 }).limit(300),
      Student.find().sort({ createdAt: -1 }).limit(300),
      Admission.find().sort({ createdAt: -1 }).limit(300),
      CompetitionApplication.find().sort({ createdAt: -1 }).limit(300),
      ExamCandidate.find({}, 'registrationNumber loginId sourceId')
    ]);

    const existingRegSet = new Set(existingCandidates.map((c) => c.registrationNumber.toUpperCase()));
    const existingLoginSet = new Set(existingCandidates.map((c) => c.loginId.toUpperCase()));
    const formatDob = (d) => {
      if (!d) return '';
      const dt = new Date(d);
      if (isNaN(dt.getTime())) return String(d);
      return dt.toISOString().split('T')[0];
    };

    const records = [];
    for (const s of feeStudents) {
      const reg = sanitizeText(s.rollNumber);
      if (!reg) continue;
      records.push({
        sourceType: 'fee',
        sourceId: String(s._id),
        registrationNumber: reg,
        studentName: s.studentName,
        fatherName: s.fatherName || '',
        dob: formatDob(s.dateOfBirth),
        course: s.courseName || '',
        photo: s.photo || '',
        phone: s.phone || '',
        alreadyAdded: existingRegSet.has(reg.toUpperCase()) || existingLoginSet.has(reg.toUpperCase())
      });
    }
    for (const s of franchiseStudents) {
      const reg = sanitizeText(s.studentId);
      if (!reg) continue;
      records.push({
        sourceType: 'student',
        sourceId: String(s._id),
        registrationNumber: reg,
        studentName: s.studentName,
        fatherName: s.fatherName || '',
        dob: formatDob(s.dob),
        course: s.courseInterest || s.courseType || '',
        photo: s.profilePhoto || '',
        phone: s.mobile || '',
        alreadyAdded: existingRegSet.has(reg.toUpperCase()) || existingLoginSet.has(reg.toUpperCase())
      });
    }
    for (const a of admissions) {
      const reg = sanitizeText(a.rollNumber);
      if (!reg) continue;
      records.push({
        sourceType: 'admission',
        sourceId: String(a._id),
        registrationNumber: reg,
        studentName: a.name,
        fatherName: a.fathersName || '',
        dob: formatDob(a.dateOfBirth),
        course: a.course || '',
        photo: a.image || '',
        phone: a.phone || '',
        alreadyAdded: existingRegSet.has(reg.toUpperCase()) || existingLoginSet.has(reg.toUpperCase())
      });
    }
    for (const c of competitions) {
      const reg = sanitizeText(c.rollNumber);
      if (!reg) continue;
      records.push({
        sourceType: 'competition',
        sourceId: String(c._id),
        registrationNumber: reg,
        studentName: c.name,
        fatherName: c.fatherName || '',
        dob: formatDob(c.dateOfBirth),
        course: c.subject || 'GK Competition',
        photo: c.image || '',
        phone: c.phone || '',
        alreadyAdded: existingRegSet.has(reg.toUpperCase()) || existingLoginSet.has(reg.toUpperCase())
      });
    }

    res.json(records);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load student directory sources', error: err.message });
  }
});

router.post('/candidates', async (req, res) => {
  try {
    const {
      examPaperId,
      registrationNumber,
      loginId,
      password,
      studentName,
      fatherName = '',
      dob = '',
      course = '',
      photo = '',
      phone = '',
      permissionGranted = false,
      sourceType = 'manual',
      sourceId = '',
      candidateType = 'niict',
      instituteName = ''
    } = req.body || {};

    const cleanReg = sanitizeText(registrationNumber);
    const cleanName = sanitizeText(studentName);
    if (!cleanReg || !cleanName) {
      return res.status(400).json({ message: 'Registration / Roll Number and Student Name are required' });
    }

    const finalLoginId = sanitizeText(loginId) || cleanReg;
    const dobPass = formatDobPassword(dob);
    const finalPassword = sanitizeText(password) || dobPass || cleanReg;
    const safeType = candidateType === 'external' ? 'external' : 'niict';
    const safeInstitute =
      sanitizeText(instituteName) ||
      (safeType === 'external' ? 'Other Institute' : 'NIICT Computer Institute Janghai');

    const existing = await ExamCandidate.findOne({ loginId: new RegExp(`^${finalLoginId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    if (existing) {
      return res.status(400).json({ message: `Login ID / Roll No "${finalLoginId}" already exists for ${existing.studentName}` });
    }

    const created = await ExamCandidate.create({
      examPaperId: examPaperId && mongoose.Types.ObjectId.isValid(examPaperId) ? examPaperId : null,
      registrationNumber: cleanReg,
      loginId: finalLoginId,
      password: finalPassword,
      studentName: cleanName,
      fatherName: sanitizeText(fatherName),
      dob: sanitizeText(dob),
      course: sanitizeText(course),
      photo: photo || '',
      phone: sanitizeText(phone),
      permissionGranted: Boolean(permissionGranted),
      sourceType,
      sourceId,
      candidateType: safeType,
      instituteName: safeInstitute
    });

    const populated = await ExamCandidate.findById(created._id).populate('examPaperId', 'title course durationMinutes totalQuestionsTarget isManagerApproved');
    res.status(201).json(populated);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to create student exam ID' });
  }
});

router.post('/candidates/bulk-import', async (req, res) => {
  try {
    const { students = [], examPaperId = null, permissionGranted = false } = req.body || {};
    if (!Array.isArray(students) || students.length === 0) {
      return res.status(400).json({ message: 'Select at least one student to generate exam ID & password' });
    }

    const createdList = [];
    const skippedList = [];

    for (const st of students) {
      const reg = sanitizeText(st.registrationNumber);
      const name = sanitizeText(st.studentName);
      if (!reg || !name) continue;

      const exists = await ExamCandidate.findOne({
        loginId: new RegExp(`^${reg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
      });
      if (exists) {
        skippedList.push(reg);
        continue;
      }

      const dobPass = formatDobPassword(st.dob);
      const doc = await ExamCandidate.create({
        examPaperId: examPaperId && mongoose.Types.ObjectId.isValid(examPaperId) ? examPaperId : null,
        registrationNumber: reg,
        loginId: reg,
        password: dobPass || reg,
        studentName: name,
        fatherName: sanitizeText(st.fatherName),
        dob: sanitizeText(st.dob),
        course: sanitizeText(st.course),
        photo: st.photo || '',
        phone: sanitizeText(st.phone),
        permissionGranted: Boolean(permissionGranted),
        sourceType: st.sourceType || 'manual',
        sourceId: sanitizeText(st.sourceId)
      });
      createdList.push(doc);
    }

    res.status(201).json({
      createdCount: createdList.length,
      skippedCount: skippedList.length,
      skippedRegistrations: skippedList
    });
  } catch (err) {
    res.status(400).json({ message: err.message || 'Bulk import failed' });
  }
});

router.put('/candidates/:id', async (req, res) => {
  try {
    const candidate = await ExamCandidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });

    const {
      examPaperId,
      registrationNumber,
      loginId,
      password,
      studentName,
      fatherName,
      dob,
      course,
      photo,
      phone,
      permissionGranted,
      candidateType,
      instituteName
    } = req.body || {};

    if (registrationNumber !== undefined) candidate.registrationNumber = sanitizeText(registrationNumber);
    if (loginId !== undefined) candidate.loginId = sanitizeText(loginId) || candidate.registrationNumber;
    if (dob !== undefined) candidate.dob = sanitizeText(dob);
    if (password !== undefined) {
      const dobPass = formatDobPassword(candidate.dob);
      candidate.password = sanitizeText(password) || dobPass || candidate.registrationNumber;
    }
    if (studentName !== undefined) candidate.studentName = sanitizeText(studentName);
    if (fatherName !== undefined) candidate.fatherName = sanitizeText(fatherName);
    if (course !== undefined) candidate.course = sanitizeText(course);
    if (photo !== undefined) candidate.photo = photo || '';
    if (phone !== undefined) candidate.phone = sanitizeText(phone);
    if (permissionGranted !== undefined) candidate.permissionGranted = Boolean(permissionGranted);
    if (candidateType !== undefined) candidate.candidateType = candidateType === 'external' ? 'external' : 'niict';
    if (instituteName !== undefined) {
      candidate.instituteName =
        sanitizeText(instituteName) ||
        (candidate.candidateType === 'external' ? 'Other Institute' : 'NIICT Computer Institute Janghai');
    }
    if (examPaperId !== undefined) {
      candidate.examPaperId = examPaperId && mongoose.Types.ObjectId.isValid(examPaperId) ? examPaperId : null;
    }

    await candidate.save();
    const populated = await ExamCandidate.findById(candidate._id).populate('examPaperId', 'title course durationMinutes totalQuestionsTarget isManagerApproved');
    res.json(populated);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to update candidate' });
  }
});

router.patch('/candidates/:id/permission', async (req, res) => {
  try {
    const candidate = await ExamCandidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });
    candidate.permissionGranted =
      req.body?.permissionGranted !== undefined ? Boolean(req.body.permissionGranted) : !candidate.permissionGranted;
    await candidate.save();
    const populated = await ExamCandidate.findById(candidate._id).populate('examPaperId', 'title course durationMinutes totalQuestionsTarget isManagerApproved');
    res.json(populated);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/candidates/bulk-permission', async (req, res) => {
  try {
    const { ids = [], all = false, permissionGranted = true, examPaperId = '' } = req.body || {};
    const filter = {};
    if (!all) {
      const validIds = Array.isArray(ids) ? ids.filter((id) => mongoose.Types.ObjectId.isValid(id)) : [];
      if (validIds.length === 0) return res.status(400).json({ message: 'No candidates selected' });
      filter._id = { $in: validIds };
    } else if (examPaperId && mongoose.Types.ObjectId.isValid(examPaperId)) {
      filter.examPaperId = examPaperId;
    }

    const result = await ExamCandidate.updateMany(filter, { $set: { permissionGranted: Boolean(permissionGranted) } });
    res.json({ modifiedCount: result.modifiedCount, permissionGranted: Boolean(permissionGranted) });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/candidates/:id/reset', async (req, res) => {
  try {
    const candidate = await ExamCandidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });

    candidate.examStatus = 'not_started';
    candidate.startedAt = null;
    candidate.submittedAt = null;
    candidate.answers = {};
    candidate.markedForReview = [];
    candidate.score = 0;
    candidate.totalMarks = 0;
    candidate.correctCount = 0;
    candidate.wrongCount = 0;
    candidate.unattemptedCount = 0;
    candidate.totalQuestionsAttempted = 0;
    candidate.percentage = 0;
    candidate.timeTakenSeconds = 0;

    await candidate.save();
    const populated = await ExamCandidate.findById(candidate._id).populate('examPaperId', 'title course durationMinutes totalQuestionsTarget isManagerApproved');
    res.json(populated);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/candidates/bulk-delete', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((id) => mongoose.Types.ObjectId.isValid(id)) : [];
    if (ids.length === 0) return res.status(400).json({ message: 'Select at least one candidate to delete' });
    const result = await ExamCandidate.deleteMany({ _id: { $in: ids } });
    res.json({ deletedCount: result.deletedCount });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.delete('/candidates/:id', async (req, res) => {
  try {
    const deleted = await ExamCandidate.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Candidate not found' });
    res.json({ message: 'Candidate deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 4. PUBLIC STUDENT EXAM PORTAL SESSION (STRICT: NO SCORES RETURNED!)
// =========================================================
function buildSanitizedPaperForStudent(paper, candidate) {
  const questions = (paper.questions || []).map((q, idx) => ({
    index: idx,
    _id: q._id,
    questionEn: q.questionEn,
    questionHi: q.questionHi,
    optionsEn: q.optionsEn || ['', '', '', ''],
    optionsHi: q.optionsHi || ['', '', '', ''],
    marks: q.marks ?? paper.marksPerQuestion ?? 1
  }));

  const durationSec = (Number(paper.durationMinutes) || 90) * 60;
  let remainingSeconds = durationSec;
  if (candidate.startedAt) {
    const elapsed = Math.floor((Date.now() - new Date(candidate.startedAt).getTime()) / 1000);
    remainingSeconds = Math.max(0, durationSec - elapsed);
  }

  return {
    paper: {
      _id: paper._id,
      title: paper.title,
      course: paper.course,
      session: paper.session,
      durationMinutes: paper.durationMinutes || 90,
      totalQuestionsTarget: paper.totalQuestionsTarget || 100,
      instructions: paper.instructions || '',
      questions
    },
    remainingSeconds
  };
}

router.post('/session/login', async (req, res) => {
  try {
    const loginId = sanitizeText(req.body?.loginId);
    const password = sanitizeText(req.body?.password);

    if (!loginId || !password) {
      return res.status(400).json({ message: 'Please enter both Student ID and Password.' });
    }

    const loginRx = new RegExp(`^${loginId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const candidate = await ExamCandidate.findOne({
      $or: [{ loginId: loginRx }, { registrationNumber: loginRx }]
    });

    if (!candidate || sanitizeText(candidate.password) !== password) {
      return res.status(401).json({ message: 'Invalid Registration ID or Password. Please check with NIICT Center Office.' });
    }

    if (candidate.examStatus === 'submitted') {
      return res.json({
        status: 'submitted',
        candidate: formatSafeCandidate(candidate),
        submittedAt: candidate.submittedAt
      });
    }

    const paper = await resolvePaperForCandidate(candidate);
    if (!paper) {
      return res.status(404).json({
        message: 'No active exam paper is configured right now. Please contact Center Manager.'
      });
    }

    const allowed = Boolean(candidate.permissionGranted && paper.isManagerApproved);
    if (!allowed) {
      return res.json({
        status: 'waiting_permission',
        candidate: formatSafeCandidate(candidate),
        paperMeta: {
          _id: paper._id,
          title: paper.title,
          course: paper.course,
          durationMinutes: paper.durationMinutes || 90,
          totalQuestionsTarget: paper.totalQuestionsTarget || 100,
          questionCount: (paper.questions || []).length,
          isManagerApproved: Boolean(paper.isManagerApproved),
          instructions: paper.instructions || ''
        }
      });
    }

    const { paper: safePaper, remainingSeconds } = buildSanitizedPaperForStudent(paper, candidate);
    res.json({
      status: 'ready',
      candidate: formatSafeCandidate(candidate),
      paper: safePaper,
      remainingSeconds,
      savedAnswers: candidate.answers || {},
      markedForReview: candidate.markedForReview || []
    });
  } catch (err) {
    console.error('Exam login error:', err);
    res.status(500).json({ message: 'Exam login failed', error: err.message });
  }
});

router.get('/session/status/:candidateId', async (req, res) => {
  try {
    const candidate = await ExamCandidate.findById(req.params.candidateId);
    if (!candidate) return res.status(404).json({ message: 'Candidate session not found' });

    if (candidate.examStatus === 'submitted') {
      return res.json({
        status: 'submitted',
        candidate: formatSafeCandidate(candidate),
        submittedAt: candidate.submittedAt
      });
    }

    const paper = await resolvePaperForCandidate(candidate);
    if (!paper) {
      return res.json({ status: 'waiting_permission', candidate: formatSafeCandidate(candidate) });
    }

    const allowed = Boolean(candidate.permissionGranted && paper.isManagerApproved);
    if (!allowed) {
      return res.json({
        status: 'waiting_permission',
        candidate: formatSafeCandidate(candidate),
        paperMeta: {
          _id: paper._id,
          title: paper.title,
          course: paper.course,
          durationMinutes: paper.durationMinutes || 90,
          totalQuestionsTarget: paper.totalQuestionsTarget || 100,
          questionCount: (paper.questions || []).length,
          isManagerApproved: Boolean(paper.isManagerApproved),
          instructions: paper.instructions || ''
        }
      });
    }

    const { paper: safePaper, remainingSeconds } = buildSanitizedPaperForStudent(paper, candidate);
    res.json({
      status: 'ready',
      candidate: formatSafeCandidate(candidate),
      paper: safePaper,
      remainingSeconds,
      savedAnswers: candidate.answers || {},
      markedForReview: candidate.markedForReview || []
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post('/session/start', async (req, res) => {
  try {
    const { candidateId } = req.body || {};
    const candidate = await ExamCandidate.findById(candidateId);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });
    if (candidate.examStatus === 'submitted') {
      return res.json({ status: 'submitted', candidate: formatSafeCandidate(candidate) });
    }

    const paper = await resolvePaperForCandidate(candidate);
    if (!paper || !candidate.permissionGranted || !paper.isManagerApproved) {
      return res.status(403).json({
        message: 'Center Manager permission is required before starting the exam.'
      });
    }

    if (!candidate.examPaperId) candidate.examPaperId = paper._id;
    if (!candidate.startedAt) candidate.startedAt = new Date();
    candidate.examStatus = 'in_progress';
    await candidate.save();

    const { remainingSeconds } = buildSanitizedPaperForStudent(paper, candidate);
    res.json({
      status: 'in_progress',
      startedAt: candidate.startedAt,
      remainingSeconds,
      candidate: formatSafeCandidate(candidate)
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/session/save-progress', async (req, res) => {
  try {
    const { candidateId, answers = {}, markedForReview = [] } = req.body || {};
    const candidate = await ExamCandidate.findById(candidateId);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });
    if (candidate.examStatus === 'submitted') {
      return res.status(400).json({ message: 'Exam already submitted' });
    }

    candidate.answers = answers && typeof answers === 'object' ? answers : {};
    candidate.markedForReview = Array.isArray(markedForReview) ? markedForReview : [];
    await candidate.save();
    res.json({ saved: true });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/session/submit', async (req, res) => {
  try {
    const { candidateId, answers = {}, markedForReview = [] } = req.body || {};
    const candidate = await ExamCandidate.findById(candidateId);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });

    if (candidate.examStatus === 'submitted') {
      return res.json({
        success: true,
        status: 'submitted',
        submittedAt: candidate.submittedAt,
        candidate: formatSafeCandidate(candidate)
      });
    }

    const paper = await resolvePaperForCandidate(candidate);
    const questions = paper?.questions || [];
    const safeAnswers = answers && typeof answers === 'object' ? answers : candidate.answers || {};

    let score = 0;
    let totalMarks = 0;
    let correctCount = 0;
    let wrongCount = 0;
    let unattemptedCount = 0;

    questions.forEach((q, idx) => {
      const qMarks = Number(q.marks) || Number(paper?.marksPerQuestion) || 1;
      totalMarks += qMarks;
      const chosen = safeAnswers[String(idx)] ?? safeAnswers[idx];
      if (chosen === undefined || chosen === null || chosen === '') {
        unattemptedCount += 1;
      } else if (Number(chosen) === Number(q.correctAnswer)) {
        correctCount += 1;
        score += qMarks;
      } else {
        wrongCount += 1;
      }
    });

    const now = new Date();
    const timeTakenSeconds = candidate.startedAt
      ? Math.max(0, Math.floor((now.getTime() - new Date(candidate.startedAt).getTime()) / 1000))
      : 0;

    candidate.answers = safeAnswers;
    candidate.markedForReview = Array.isArray(markedForReview) ? markedForReview : [];
    candidate.score = score;
    candidate.totalMarks = totalMarks;
    candidate.correctCount = correctCount;
    candidate.wrongCount = wrongCount;
    candidate.unattemptedCount = unattemptedCount;
    candidate.totalQuestionsAttempted = correctCount + wrongCount;
    candidate.percentage = totalMarks > 0 ? Number(((score / totalMarks) * 100).toFixed(2)) : 0;
    candidate.timeTakenSeconds = timeTakenSeconds;
    candidate.examStatus = 'submitted';
    candidate.submittedAt = now;

    await candidate.save();

    // STRICTLY NO SCORE / MARKS RETURNED TO STUDENT ON SUBMIT!
    res.json({
      success: true,
      status: 'submitted',
      submittedAt: candidate.submittedAt,
      candidate: formatSafeCandidate(candidate)
    });
  } catch (err) {
    console.error('Submit exam error:', err);
    res.status(500).json({ message: 'Failed to submit exam', error: err.message });
  }
});

module.exports = router;
