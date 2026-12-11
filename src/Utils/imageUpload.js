// utils/imageUpload.js
import { v2 as cloudinary } from 'cloudinary';
import streamifier from 'streamifier';
// config/env.js
import dotenv from "dotenv";
dotenv.config();

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true
});

export const uploadToCloudinary = (buffer, folder = 'products', options = {}) => {
  const { width = 800, height = 800, crop = 'limit', format } = options;
  return new Promise((resolve, reject) => {
    if (!buffer) return reject(new Error('Missing buffer for Cloudinary upload'));

    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: 'auto',
        // Force a delivery format when asked (training images use webp).
        ...(format ? { format } : {}),
        transformation: [
          { width, height, crop },
          { quality: 'auto:good' }
        ]
      },
      (error, result) => {
        if (error) {
          console.error('Cloudinary upload error:', error);
          return reject(new Error('Failed to upload file to Cloudinary'));
        }
        resolve(result);
      }
    );

    streamifier.createReadStream(buffer).pipe(uploadStream);
  });
};

