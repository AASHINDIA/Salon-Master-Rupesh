import express from "express";
import { getProductsGroupedByUser, getProductsById } from "../../Controller/sopandproductcontroller/SoproductController.js";
const router = express.Router();

router.get("/getproducts", getProductsGroupedByUser);
router.get("/getproduct/:pid", getProductsById);
router.get("/getproducts/:pid", getProductsById);

export default router;