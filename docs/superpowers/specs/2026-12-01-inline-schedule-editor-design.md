# Inline schedule editing

The user approved editing in place: Edit replaces the selected schedule card with the existing form. Save changes updates the same schedule and restores its card; Cancel restores it without saving. The list retains its order and other schedules remain visible. Add meeting continues to open a separate form above the list. Polling preserves drafts and focus; failed saves keep the form open. Project assignment, prompt editing and direct schedule links remain supported.

## Approaches

The user chose replacing the card because the schedule appears once and retains its position. A modal would separate editing from the list but constrain the long prompt form. The existing separate form leaves the card visible and caused confusion.

Move the single form rather than duplicate its controls or handlers. Reconcile list children without moving an already positioned editor during polling. Preserve all HTTP and storage formats. No backend changes, commits or pushes.
