/**
 * Review Comments: comments on lines of a diff, kept for one session until a
 * message carries them to that session's agent. The domain answers the
 * sessions domain's `SessionInputObserver` port, which gives a cancelled
 * input's comments back.
 */
export {
  ReviewCommentService,
  ReviewCommentServiceLayer,
  SessionInputObserverLayer,
  type ReviewCommentPage,
} from "./service";
