const express = require('express');
const router = express.Router();
const Admission = require('../models/Admission');
const mongoose = require('mongoose');
const { generateSimpleSerialRollNumber } = require('../utils/rollNumberGenerator');

// Get all admissions
router.get('/', async (req, res) => {
  try {
    const admissions = await Admission.find();
    res.json(admissions);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Get single admission
router.get('/:id', async (req, res) => {
  try {
    const admission = await Admission.findById(req.params.id);
    if (!admission) {
      return res.status(404).json({ message: 'Admission not found' });
    }
    res.json(admission);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Create new admission
router.post('/', async (req, res) => {
  try {
    // Generate serial roll number
    const rollNumber = await generateSimpleSerialRollNumber();
    
    const admission = new Admission({
      name: req.body.name,
      fathersName: req.body.fathersName,
      mothersName: req.body.mothersName,
      email: req.body.email || '',
      phone: req.body.phone,
      parentPhone: req.body.parentPhone || '',
      course: req.body.course,
      religion: req.body.religion || '',
      sex: req.body.sex || '',
      aadhaarNumber: req.body.aadhaarNumber || '',
      centerName: req.body.centerName || 'NIICT Computer Institute Janghai',
      admissionFee: Number(req.body.admissionFee) || 0,
      admissionMonth: req.body.admissionMonth || '',
      dateOfBirth: req.body.dateOfBirth,
      dateOfAdmission: req.body.dateOfAdmission,
      address: req.body.address,
      education: req.body.education,
      image: req.body.image,
      rollNumber: rollNumber
    });

    const newAdmission = await admission.save();
    res.status(201).json(newAdmission);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Update admission (status or full details)
async function updateAdmissionHandler(req, res) {
  try {
    const admission = await Admission.findById(req.params.id);
    if (!admission) {
      return res.status(404).json({ message: 'Admission not found' });
    }

    const editableStringFields = [
      'name',
      'fathersName',
      'mothersName',
      'email',
      'phone',
      'parentPhone',
      'course',
      'religion',
      'sex',
      'aadhaarNumber',
      'centerName',
      'admissionMonth',
      'address',
      'education',
      'status',
      'image'
    ];
    for (const key of editableStringFields) {
      if (req.body[key] !== undefined) {
        admission[key] =
          key === 'status' && typeof req.body[key] === 'string'
            ? req.body[key].trim().toLowerCase()
            : req.body[key];
      }
    }
    if (req.body.admissionFee !== undefined) {
      admission.admissionFee = Math.max(0, Number(req.body.admissionFee) || 0);
    }
    if (req.body.dateOfBirth !== undefined) {
      admission.dateOfBirth = req.body.dateOfBirth;
    }
    if (req.body.dateOfAdmission !== undefined) {
      admission.dateOfAdmission = req.body.dateOfAdmission;
    }

    const updatedAdmission = await admission.save();
    res.json(updatedAdmission);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

router.patch('/:id', updateAdmissionHandler);
router.put('/:id', updateAdmissionHandler);

// Delete admission
router.delete('/:id', async (req, res) => {
  try {
    console.log('Attempting to delete admission with ID:', req.params.id);
    
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      console.log('Invalid admission ID format');
      return res.status(400).json({ message: 'Invalid admission ID format' });
    }

    const deletedAdmission = await Admission.findByIdAndDelete(req.params.id);
    
    if (!deletedAdmission) {
      console.log('Admission not found with ID:', req.params.id);
      return res.status(404).json({ message: 'Admission not found' });
    }

    console.log('Successfully deleted admission:', deletedAdmission._id);
    res.json({ 
      message: 'Admission deleted successfully',
      deletedId: deletedAdmission._id
    });
  } catch (err) {
    console.error('Error deleting admission:', err);
    res.status(500).json({ 
      message: 'Error deleting admission',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
});

module.exports = router;
