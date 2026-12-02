-- Customer sign-in moves from email links to email and password (decisions.md A-111).
-- Unused sign-in links are dropped with the table: they could not be used any more anyway.
DROP TABLE "MagicLinkToken";

-- Customers now ask for password resets too.
CREATE INDEX "PasswordReset_userId_idx" ON "PasswordReset"("userId");
