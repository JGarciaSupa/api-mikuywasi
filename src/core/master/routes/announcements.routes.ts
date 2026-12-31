import { Hono } from 'hono';
import { masterAuthMiddleware } from '../middleware/auth.middleware';
import { validateCreateAnnouncement, validateUpdateAnnouncement } from '../validations/announcements.validation';
import {
  getAllAnnouncementsController,
  createAnnouncementController,
  updateAnnouncementController,
  deleteAnnouncementController,
} from '../controllers/announcements.controller';

const router = new Hono();

router.use('*', masterAuthMiddleware);

router.get('/', getAllAnnouncementsController);
router.post('/', validateCreateAnnouncement, createAnnouncementController);
router.patch('/:id', validateUpdateAnnouncement, updateAnnouncementController);
router.delete('/:id', deleteAnnouncementController);

export default router;
