const express = require('express');
const router = express.Router();
const Course = require('../models/Course');
const CourseFeePlan = require('../models/CourseFeePlan');

function parseDurationMonths(durationStr, fallback = 3) {
  if (!durationStr) return fallback;
  const s = String(durationStr).toLowerCase();
  const yearMatch = s.match(/(\d+)\s*year/);
  if (yearMatch) return Math.max(1, parseInt(yearMatch[1], 10) * 12);
  const monthMatch = s.match(/(\d+)\s*month/);
  if (monthMatch) return Math.max(1, parseInt(monthMatch[1], 10));
  const numMatch = s.match(/(\d+)/);
  if (numMatch) return Math.max(1, parseInt(numMatch[1], 10));
  return fallback;
}

function deriveShortCode(title = '') {
  const paren = title.match(/\(([^)]+)\)/);
  if (paren && paren[1].length <= 12) return paren[1].toUpperCase();
  const firstWord = title.trim().split(/[\s(]/)[0] || '';
  return firstWord.slice(0, 10).toUpperCase();
}

function syncPlanFromCourse(course) {
  if (!course || !course.title) return Promise.resolve();
  const durationMonths = (Number(course.durationMonths) || 0) > 0
    ? Number(course.durationMonths)
    : parseDurationMonths(course.duration, 3);

  const hasFeeFields =
    (Number(course.admissionFee) || 0) > 0 ||
    (Number(course.bookFee) || 0) > 0 ||
    (Number(course.monthlyFee) || 0) > 0;

  let admissionFee = 0;
  let bookFee = 0;
  let monthlyFee = 0;

  if (hasFeeFields) {
    admissionFee = Math.max(0, Number(course.admissionFee) || 0);
    bookFee = Math.max(0, Number(course.bookFee) || 0);
    monthlyFee = Math.max(0, Number(course.monthlyFee) || 0);
  } else {
    const totalPrice = Number(String(course.price || '').replace(/[^0-9.]/g, '')) || 0;
    if (totalPrice <= 0) return Promise.resolve();
    admissionFee = totalPrice >= 8000 ? 1000 : totalPrice >= 4000 ? 500 : 400;
    bookFee = totalPrice >= 8000 ? 1000 : totalPrice >= 4000 ? 500 : 300;
    if (admissionFee + bookFee >= totalPrice) {
      admissionFee = Math.round(totalPrice * 0.2);
      bookFee = Math.round(totalPrice * 0.15);
    }
    const remainder = Math.max(0, totalPrice - admissionFee - bookFee);
    const rawMonthly = durationMonths > 0 ? remainder / durationMonths : remainder;
    monthlyFee = rawMonthly >= 100 ? Math.floor(rawMonthly / 50) * 50 : Math.floor(rawMonthly);
    const leftover = remainder - monthlyFee * durationMonths;
    admissionFee += Math.max(0, Math.round(leftover));
  }

  return CourseFeePlan.findOneAndUpdate(
    { $or: [{ courseId: course._id }, { courseName: course.title.trim() }] },
    {
      $set: {
        courseId: course._id,
        courseName: course.title.trim(),
        shortCode: deriveShortCode(course.title),
        durationMonths,
        admissionFee,
        bookFee,
        monthlyFee,
        description: course.description || ''
      }
    },
    { upsert: true, new: true }
  ).catch((err) => console.error('Fee plan sync error:', err.message));
}

// Get all courses
router.get('/', async (req, res) => {
  try {
    const courses = await Course.find().sort({ createdAt: -1 });
    res.json(courses);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Get single course
router.get('/:id', async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ message: 'Course not found' });
    res.json(course);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Create course
router.post('/', async (req, res) => {
  const course = new Course(req.body);
  try {
    const newCourse = await course.save();
    await syncPlanFromCourse(newCourse);
    res.status(201).json(newCourse);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Update course (PUT & PATCH)
const updateCourseHandler = async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ message: 'Course not found' });

    Object.assign(course, req.body);
    const updatedCourse = await course.save();
    await syncPlanFromCourse(updatedCourse);
    res.json(updatedCourse);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
};

router.put('/:id', updateCourseHandler);
router.patch('/:id', updateCourseHandler);

// Delete course
router.delete('/:id', async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ message: 'Course not found' });

    await course.deleteOne();
    res.json({ message: 'Course deleted' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
