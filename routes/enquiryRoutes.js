const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Enquiry = require('../models/Enquiry');

// List all enquiries (optional ?status=pending|admitted|closed&search=...)
router.get('/', async (req, res) => {
  try {
    const { status = 'All', search = '' } = req.query;
    const query = {};
    if (status && status !== 'All') {
      query.status = status;
    }
    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { name: rx },
        { fatherName: rx },
        { phone: rx },
        { address: rx },
        { courseName: rx },
        { remarks: rx }
      ];
    }

    const enquiries = await Enquiry.find(query).sort({ createdAt: -1 }).lean();
    res.json(enquiries);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load enquiries', error: err.message });
  }
});

// Get single enquiry
router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid enquiry ID' });
    }
    const enquiry = await Enquiry.findById(req.params.id).lean();
    if (!enquiry) return res.status(404).json({ message: 'Enquiry not found' });
    res.json(enquiry);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Create walk-in enquiry
router.post('/', async (req, res) => {
  try {
    const {
      name,
      fatherName = '',
      phone,
      address = '',
      courseName,
      enquiryDate,
      followUpDate = null,
      remarks = ''
    } = req.body || {};

    if (!name || !String(name).trim() || !phone || !String(phone).trim() || !courseName || !String(courseName).trim()) {
      return res.status(400).json({ message: 'Student Name, Mobile Number, and Course are required' });
    }

    const enqDt = enquiryDate ? new Date(enquiryDate) : new Date();
    const validEnqDt = isNaN(enqDt.getTime()) ? new Date() : enqDt;
    const fupDt = followUpDate ? new Date(followUpDate) : null;
    const validFupDt = fupDt && !isNaN(fupDt.getTime()) ? fupDt : null;

    const enquiry = await Enquiry.create({
      name: String(name).trim(),
      fatherName: String(fatherName || '').trim(),
      phone: String(phone).trim(),
      address: String(address || '').trim(),
      courseName: String(courseName).trim(),
      enquiryDate: validEnqDt,
      followUpDate: validFupDt,
      remarks: String(remarks || '').trim(),
      status: 'pending'
    });

    res.status(201).json(enquiry);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to save enquiry' });
  }
});

// Update enquiry
router.put('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid enquiry ID' });
    }
    const enquiry = await Enquiry.findById(req.params.id);
    if (!enquiry) return res.status(404).json({ message: 'Enquiry not found' });

    const { name, fatherName, phone, address, courseName, enquiryDate, followUpDate, remarks, status } = req.body || {};
    if (name !== undefined && String(name).trim()) enquiry.name = String(name).trim();
    if (fatherName !== undefined) enquiry.fatherName = String(fatherName || '').trim();
    if (phone !== undefined && String(phone).trim()) enquiry.phone = String(phone).trim();
    if (address !== undefined) enquiry.address = String(address || '').trim();
    if (courseName !== undefined && String(courseName).trim()) enquiry.courseName = String(courseName).trim();
    if (remarks !== undefined) enquiry.remarks = String(remarks || '').trim();
    if (enquiryDate !== undefined) {
      const dt = new Date(enquiryDate);
      if (!isNaN(dt.getTime())) enquiry.enquiryDate = dt;
    }
    if (followUpDate !== undefined) {
      if (!followUpDate) enquiry.followUpDate = null;
      else {
        const dt = new Date(followUpDate);
        if (!isNaN(dt.getTime())) enquiry.followUpDate = dt;
      }
    }
    if (status && ['pending', 'admitted', 'closed'].includes(status)) {
      enquiry.status = status;
    }

    await enquiry.save();
    res.json(enquiry);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to update enquiry' });
  }
});

// Delete enquiry
router.delete('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid enquiry ID' });
    }
    const deleted = await Enquiry.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Enquiry not found' });
    res.json({ message: 'Enquiry deleted', deletedId: deleted._id });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
