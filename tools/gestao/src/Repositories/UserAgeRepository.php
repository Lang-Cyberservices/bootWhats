<?php

declare(strict_types=1);

namespace Gestao\Repositories;

use PDO;
use PDOException;

/**
 * Token do /minhaidade e idade registrada. O bot (services/AgeService.js) cria os tokens e
 * anuncia as linhas de user_ages com announcedAt nulo. Datas em UTC, como o Prisma grava.
 */
final class UserAgeRepository
{
    private const DUPLICATE_KEY = 1062;

    public function __construct(private PDO $pdo)
    {
    }

    public function isTokenValid(string $tokenHash): bool
    {
        $stmt = $this->pdo->prepare(
            'SELECT 1 FROM age_tokens WHERE tokenHash = :hash AND expiresAt > UTC_TIMESTAMP(3)'
        );
        $stmt->execute(['hash' => $tokenHash]);
        return $stmt->fetchColumn() !== false;
    }

    /**
     * Gasta o token e registra a idade. Devolve false se o token já foi usado, venceu ou foi
     * trocado por outro, ou se a pessoa já tem idade registrada.
     */
    public function register(string $tokenHash, int $age, string $comment): bool
    {
        $this->pdo->beginTransaction();
        try {
            // FOR UPDATE: dois envios do mesmo link esperam um pelo outro e só o primeiro acha a linha.
            $stmt = $this->pdo->prepare(
                'SELECT id, authorId, lid, phone, chatId FROM age_tokens
                 WHERE tokenHash = :hash AND expiresAt > UTC_TIMESTAMP(3) FOR UPDATE'
            );
            $stmt->execute(['hash' => $tokenHash]);
            $token = $stmt->fetch();
            if ($token === false) {
                $this->pdo->rollBack();
                return false;
            }

            $this->pdo->prepare('DELETE FROM age_tokens WHERE id = :id')->execute(['id' => $token['id']]);

            $registered = true;
            try {
                $this->pdo->prepare(
                    'INSERT INTO user_ages (authorId, lid, phone, chatId, age, comment, registeredAt)
                     VALUES (:authorId, :lid, :phone, :chatId, :age, :comment, UTC_TIMESTAMP(3))'
                )->execute([
                    'authorId' => $token['authorId'],
                    'lid' => $token['lid'],
                    'phone' => $token['phone'],
                    'chatId' => $token['chatId'],
                    'age' => $age,
                    'comment' => $comment,
                ]);
            } catch (PDOException $e) {
                if (($e->errorInfo[1] ?? null) !== self::DUPLICATE_KEY) {
                    throw $e;
                }
                $registered = false;
            }

            $this->pdo->commit();
            return $registered;
        } catch (\Throwable $e) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $e;
        }
    }
}
