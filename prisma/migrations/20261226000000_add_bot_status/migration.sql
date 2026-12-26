-- CreateTable
CREATE TABLE `bot_status` (
    `process` VARCHAR(32) NOT NULL,
    `state` VARCHAR(32) NOT NULL,
    `waState` VARCHAR(32) NULL,
    `qr` TEXT NULL,
    `qrAt` DATETIME(3) NULL,
    `startedAt` DATETIME(3) NULL,
    `readyAt` DATETIME(3) NULL,
    `lastHeartbeatAt` DATETIME(3) NULL,
    `lastMessageAt` DATETIME(3) NULL,
    `lastDisconnectAt` DATETIME(3) NULL,
    `lastDisconnectReason` VARCHAR(191) NULL,
    `reconnects` INTEGER NOT NULL DEFAULT 0,
    `wwebVersion` VARCHAR(64) NULL,
    `pid` INTEGER NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`process`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `bot_connection_events` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `event` VARCHAR(32) NOT NULL,
    `detail` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `bot_connection_events_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `bot_commands` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `command` VARCHAR(32) NOT NULL,
    `requestedBy` VARCHAR(32) NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'pending',
    `result` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `processedAt` DATETIME(3) NULL,

    INDEX `bot_commands_status_createdAt_idx`(`status`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
