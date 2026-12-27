import { Router } from "express";

import {
  getPreferences,
  removePushToken,
  savePushToken,
  updatePreferences,
} from "../controls/notification.controls.js";

import { authenticate } from "../middleware/auth.middleware.js";

const router: Router = Router();

// device tokens of the authenticated user
router.post("/push-token", authenticate, savePushToken);
router.delete("/push-token", authenticate, removePushToken);

// Settings > Notifications
router.get("/preferences", authenticate, getPreferences);
router.put("/preferences", authenticate, updatePreferences);

export default router;
