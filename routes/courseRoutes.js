const express = require('express');
const router = express.Router();
const Course = require('../models/Course');
const CourseFeePlan = require('../models/CourseFeePlan');

function syncPlanFromCourse(course) {
  if (!course || !course.title) return Promise.resolve();
  const hasFeeFields =
    (Number(course.admissionFee) || 0) > 0 ||
    (Number(course.bookFee) || 0) > 0 ||
    (Number(course.monthlyFee) || 0) > 0 ||
    (Number(course.durationMonths) || 0) > 0;
  if (!hasFeeFields) return Promise.resolve();

  return CourseFeePlan.findOneAndUpdate(
    { $or: [{ courseId: course._id }, { courseName: course.title.trim() }] },
    {
      $set: {
        courseId: course._id,
        courseName: course.title.trim(),
        durationMonths: Math.max(1, Number(course.durationMonths) || 3),
        admissionFee: Math.max(0, Number(course.admissionFee) || 0),
        bookFee: Math.max(0, Number(course.bookFee) || 0),
        monthlyFee: Math.max(0, Number(course.monthlyFee) || 0),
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
