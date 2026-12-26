<?php

declare(strict_types=1);

namespace Gestao\Controllers;

use Gestao\BotHealth;
use Gestao\Config;
use Gestao\Repositories\BotStatusRepository;
use Gestao\Repositories\ErrorLogRepository;
use Gestao\Repositories\VersionRepository;

/**
 * GET /status — JSON para outros sistemas (monitor de uptime etc.).
 *
 * Sem token: so o minimo (ok, estado, idade do heartbeat). Com STATUS_API_KEY (Authorization: Bearer,
 * X-Api-Key ou ?key=): detalhes do bot, do worker, da fila e o historico recente. Token errado: 401.
 * HTTP 200 quando o bot esta `ready` e vivo, 503 caso contrario. O QR nunca sai daqui.
 */
final class StatusController
{
    private const EVENTS_LIMIT = 10;

    public function __construct(
        private BotStatusRepository $status,
        private ErrorLogRepository $errors,
        private VersionRepository $versions
    ) {
    }

    public function index(): void
    {
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');

        $token = $this->providedToken();
        $expected = (string) Config::env('STATUS_API_KEY', '');
        $detailed = false;
        if ($token !== null) {
            if ($expected === '' || !hash_equals($expected, $token)) {
                http_response_code(401);
                echo json_encode(['error' => 'invalid_key']);
                return;
            }
            $detailed = true;
        }

        try {
            $bot = $this->status->find('bot');
        } catch (\PDOException $e) {
            http_response_code(503);
            echo json_encode(['ok' => false, 'state' => 'unknown', 'error' => 'database_unavailable']);
            return;
        }

        $ok = BotHealth::isHealthy($bot);
        $payload = [
            'ok' => $ok,
            'state' => BotHealth::effectiveState($bot),
            'heartbeatAgeSec' => $this->intOrNull($bot['heartbeatAgeSec'] ?? null),
            'checkedAt' => gmdate('Y-m-d\TH:i:s\Z'),
        ];

        if ($detailed) {
            $payload += $this->details($bot);
        }

        http_response_code($ok ? 200 : 503);
        echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    }

    /** @param array<string, mixed>|null $bot */
    private function details(?array $bot): array
    {
        $analyzer = $this->status->find('analyzer');

        return [
            'bot' => $bot === null ? null : [
                'lastKnownState' => $bot['state'],
                'waState' => $bot['waState'],
                'startedAt' => BotHealth::isoUtc($bot['startedAt']),
                'readyAt' => BotHealth::isoUtc($bot['readyAt']),
                'readyForSec' => $bot['state'] === 'ready' ? $this->intOrNull($bot['readyAgeSec']) : null,
                'lastMessageAt' => BotHealth::isoUtc($bot['lastMessageAt']),
                'lastMessageAgeSec' => $this->intOrNull($bot['lastMessageAgeSec']),
                'reconnectsSinceBoot' => (int) $bot['reconnects'],
                'lastDisconnectAt' => BotHealth::isoUtc($bot['lastDisconnectAt']),
                'lastDisconnectReason' => $bot['lastDisconnectReason'],
                'wwebVersion' => $bot['wwebVersion'],
                'pid' => $this->intOrNull($bot['pid']),
            ],
            'analyzer' => $analyzer === null ? null : [
                'ok' => BotHealth::isHealthy($analyzer),
                'state' => BotHealth::effectiveState($analyzer),
                'heartbeatAgeSec' => $this->intOrNull($analyzer['heartbeatAgeSec']),
                'startedAt' => BotHealth::isoUtc($analyzer['startedAt']),
            ],
            'queue' => $this->status->queueStats(),
            'unresolvedErrors' => $this->errors->countUnresolved(),
            'version' => $this->versions->latest(),
            'events' => array_map(static fn (array $e): array => [
                'event' => $e['event'],
                'detail' => $e['detail'],
                'at' => BotHealth::isoUtc($e['createdAt']),
            ], $this->status->recentEvents(self::EVENTS_LIMIT)),
        ];
    }

    private function providedToken(): ?string
    {
        $auth = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
        if ($auth === '' && function_exists('getallheaders')) {
            foreach (getallheaders() as $name => $value) {
                if (strcasecmp($name, 'Authorization') === 0) {
                    $auth = (string) $value;
                }
            }
        }
        if (preg_match('/^Bearer\s+(.+)$/i', $auth, $m)) {
            return trim($m[1]);
        }

        $key = $_SERVER['HTTP_X_API_KEY'] ?? $_GET['key'] ?? null;
        return is_string($key) && $key !== '' ? $key : null;
    }

    private function intOrNull(mixed $value): ?int
    {
        return $value === null ? null : (int) $value;
    }
}
