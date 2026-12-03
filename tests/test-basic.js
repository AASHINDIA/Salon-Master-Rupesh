import { User, Wallet } from '../src/models/index.js';
import { connectDB, disconnectDB } from '../src/Config/db.js';
import { razorpay, getSession } from '../src/Config/index.js';
import { v4 as uuidv4 } from 'uuid';

async function test() {
  await connectDB();
  
  // Create a test user
  const user = await User.create({
    name: 'Test User',
    email: 'test@example.com',
    phone: '+919876543210',
    whatsappOptIn: true,
  });
  
  // Create wallet
  const wallet = await Wallet.create({
    userId: user._id,
    balance: 0,
    heldBalance: 0,
    currency: 'INR',
    status: 'ACTIVE',
  });
  
  console.log('User:', user.email);
  console.log('Wallet:', { balance: wallet.balance });
  
  // Test topup - create order
  const orderId = uuidv4();
  const amountInPaise = 10000; // 100 INR
  
  const { order } = await razorpay.orders.create({
    amount: amountInPaise * 100, // Razorpay expects paise
    currency: 'INR',
    receipt: orderId,
  });
  
  console.log('Razorpay order created:', order.id);
  
  // Test debit
  try {
    const result = await Wallet.findOneAndUpdate(
      { _id: wallet._id, balance: { $gte: 10000 } },
      { $inc: { balance: -10000, version: 1 } },
      { new: true }
    );
    
    console.log('Debit successful:', { balance: result.balance });
  } catch (error) {
    console.log('Debit failed:', error.message);
  }
  
  await disconnectDB();
}

test().catch(console.error);