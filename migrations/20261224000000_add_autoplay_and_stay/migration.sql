-- AlterTable
ALTER TABLE "Setting" ADD COLUMN "autoplay" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Setting" ADD COLUMN "stayInVoice" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Setting" ADD COLUMN "stayChannelId" TEXT;
