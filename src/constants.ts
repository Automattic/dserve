export const ONE_SECOND = 1000;
export const ONE_MINUTE = 60 * ONE_SECOND;
export const FIVE_MINUTES = 5 * ONE_MINUTE;
export const TEN_MINUTES = 10 * ONE_MINUTE;
export const ONE_HOUR = 60 * ONE_MINUTE;
// Images built this recently run even when their commit is no longer a branch head:
// CI e2e runs load `?image=…:build-N` and must survive a push to the branch mid-run.
export const IMAGE_GRACE_PERIOD = 3 * ONE_HOUR;
export const CONTAINER_EXPIRY_TIME = 60 * ONE_MINUTE;

export const START_TIME = Date.now();
