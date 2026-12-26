<?php

declare(strict_types=1);

namespace Gestao\Controllers;

use Gestao\BotHealth;
use Gestao\Repositories\BotStatusRepository;

/** ?route=connection — estado da conexao do WhatsApp, QR para parear e historico de quedas. */
final class ConnectionController
{
    private const EVENTS_LIMIT = 50;

    public function __construct(private BotStatusRepository $status)
    {
    }

    public function index(): void
    {
        if ($_SERVER['REQUEST_METHOD'] === 'POST') {
            $action = (string) ($_POST['action'] ?? '');
            if ($action === 'reconnect') {
                $phone = $_SESSION['admin_phone'] ?? null;
                $queued = $this->status->requestCommand('reconnect', is_string($phone) ? $phone : null);
                $_SESSION['connection_flash'] = $queued
                    ? 'Pedido de reconexao enviado. O bot verifica a cada 5 s.'
                    : 'Ja existe um pedido de reconexao em andamento.';
            }
            header('Location: /?route=connection');
            exit;
        }

        $bot = $this->status->find('bot');
        $analyzer = $this->status->find('analyzer');

        if (($_GET['format'] ?? '') === 'json') {
            $this->json($bot);
            return;
        }

        $state = BotHealth::effectiveState($bot);
        $qr = BotHealth::freshQr($bot);
        $analyzerState = BotHealth::effectiveState($analyzer);
        $events = $this->status->recentEvents(self::EVENTS_LIMIT);
        $lastCommand = $this->status->latestCommand();
        $flash = $_SESSION['connection_flash'] ?? null;
        unset($_SESSION['connection_flash']);

        require __DIR__ . '/../Views/connection.php';
    }

    /** Consultado pela pagina a cada poucos segundos para trocar o QR sem recarregar. */
    private function json(?array $bot): void
    {
        $command = $this->status->latestCommand();
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');
        echo json_encode([
            'state' => BotHealth::effectiveState($bot),
            'qr' => BotHealth::freshQr($bot),
            'heartbeatAgeSec' => isset($bot['heartbeatAgeSec']) ? (int) $bot['heartbeatAgeSec'] : null,
            'commandId' => $command !== null ? (int) $command['id'] : null,
            'commandStatus' => $command['status'] ?? null,
        ], JSON_UNESCAPED_SLASHES);
    }
}
