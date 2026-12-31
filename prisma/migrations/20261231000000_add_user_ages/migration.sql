-- CreateTable
CREATE TABLE `age_tokens` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `tokenHash` VARCHAR(64) NOT NULL,
    `authorId` VARCHAR(191) NOT NULL,
    `lid` VARCHAR(191) NULL,
    `phone` VARCHAR(32) NULL,
    `chatId` VARCHAR(191) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `age_tokens_tokenHash_key`(`tokenHash`),
    INDEX `age_tokens_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `user_ages` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `authorId` VARCHAR(191) NOT NULL,
    `lid` VARCHAR(191) NULL,
    `phone` VARCHAR(32) NULL,
    `chatId` VARCHAR(191) NOT NULL,
    `age` INTEGER NOT NULL,
    `comment` TEXT NOT NULL,
    `registeredAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `announcedAt` DATETIME(3) NULL,

    UNIQUE INDEX `user_ages_lid_key`(`lid`),
    UNIQUE INDEX `user_ages_phone_key`(`phone`),
    INDEX `user_ages_announcedAt_idx`(`announcedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

