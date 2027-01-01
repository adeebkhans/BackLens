import express, { Request, Response } from "express";
import { listItems } from "./items";

const app = express();
const router = express.Router();

router.get("/items", (req: Request, res: Response) => {
  res.status(200).json(listItems());
});

app.use(express.json());
app.use("/api", router);
app.listen(3000);
