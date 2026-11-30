import cron from "node-cron";
import JobPosting from "../../Modal/JOB/JobPosting.js";
import Candidate from "../../Modal/Candidate/Candidate.js";
import Emp from "../../Modal/Dummaydata/Emp.js";
import { expireClaims } from "../../services/claimService.js";
import { completeCoolingTransfers } from "../../services/transferService.js";
import { sweepDisputes } from "../../services/disputeService.js";

cron.schedule("0 0 * * *", async () => {
  try {
    console.log("⏰ Running daily cron job to deactivate old jobs and candidates...");

    // Calculate 10 days ago
    const tenDaysAgo = new Date();
    tenDaysAgo.setDate(tenDaysAgo.getDate() - 10);

    // Update jobs older than 10 days
    await JobPosting.updateMany(
      { createdAt: { $lt: tenDaysAgo }, is_active: true },
      { $set: { is_active: false } }
    );

    // Update candidates older than 10 days
    await Candidate.updateMany(
      { available_for_join_start: { $lt: tenDaysAgo }, available_for_join: true },
      { $set: { available_for_join: false } }
    );

    await Emp.updateMany(
      { createdAt: { $lt: tenDaysAgo }, available_for_join: true },
      { $set: { available_for_join: false } }
    );

    console.log("✅ Cron job finished: Old jobs & candidates deactivated.");
  } catch (error) {
    console.error("❌ Error running cron job:", error);
  }
});

// Release listings whose claim has passed its whole-claim lifetime.
cron.schedule("*/15 * * * *", async () => {
  try {
    const { expired } = await expireClaims();
    if (expired > 0) {
      console.log(`⏰ Released ${expired} expired salon claim(s).`);
    }
  } catch (error) {
    console.error("❌ Error expiring salon claims:", error);
  }
});

// Finish ownership transfers whose cooling period has ended.
cron.schedule("*/10 * * * *", async () => {
  try {
    const { completed, failed } = await completeCoolingTransfers();
    if (completed || failed) {
      console.log(`🔁 Transfers completed: ${completed}, failed: ${failed}`);
    }
  } catch (error) {
    console.error("❌ Error completing transfers:", error);
  }
});

// Escalate disputes the current owner never answered.
cron.schedule("0 * * * *", async () => {
  try {
    const { escalated } = await sweepDisputes();
    if (escalated > 0) {
      console.log(`⚖️ Escalated ${escalated} unanswered dispute(s).`);
    }
  } catch (error) {
    console.error("❌ Error sweeping disputes:", error);
  }
});
