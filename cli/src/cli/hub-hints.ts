/**
 * hub 短信码与改名类错误的专项 hint（key = hub 的 code；code 本身原样透传不改写）。
 * sub-account delete 与 account rename 两条命令共用这张表，不要复制。
 * 429 的两个码（rateLimited、smsQuotaExhausted）不给 hint。
 */
export const HUB_HINTS: Record<string, string> = {
  smsCodeInvalid: 'wrong or expired code — run without --code first to send a new one',
  noVerificationMethod: 'the main account has no phone number to verify by SMS',
  smsSendFailed: 'the SMS could not be sent — try again',
  E_DELETION_SCHEDULED:
    'this account has a deletion scheduled (cooling-off period) — renaming is paused until the scheduled deletion is cancelled',
  accountNameTaken: 'the new name is already taken by another account — pick a different name',
  accountNameChangeLimit:
    'the yearly account-name change is used up — try again when the 365-day window allows',
};
