import { Router } from "express";
import { deleteConversation } from "../controls/conversation.controls.js";
import { authenticate } from "../middleware/auth.middleware.js";

const router: Router = Router();

router.delete("/:conversationId", authenticate, deleteConversation);

export default router;
