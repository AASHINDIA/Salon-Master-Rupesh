import express from 'express';
import { getInterestsForUserListings, getInterestsForAllUserListings, expressInterest, getUserInterests ,withdrawInterest,getAllInterests,deleteInterest} from '../../Controller/InterestedController/InterestedController.js';
import { protect } from '../../Middlewares/authMiddleware/auth.js';
const router = express.Router();


// expressInterest in a listing
router.post('/express-interest', protect, expressInterest);
// get all interests expressed by the logged-in user    
router.get('/getUserInterests', protect, getUserInterests);

// Get every lead/interest across all listings owned by the logged-in user
router.get('/user-listings', protect, getInterestsForAllUserListings);

// Get interests for all listings of the logged-in user
router.get('/user-listings/:adId', protect, getInterestsForUserListings);
router.delete('/withdraw-interest/:interestId', protect, withdrawInterest);

router.post('/all-interests', protect, getAllInterests);
router.delete('/delete-interest/:interestId', protect, deleteInterest);



export default router;
