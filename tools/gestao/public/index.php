<?php

declare(strict_types=1);

use Gestao\Auth;
use Gestao\Database;
use Gestao\Middleware;
use Gestao\Pm2;
use Gestao\Controllers\AuthController;
use Gestao\Controllers\AdminController;
use Gestao\Controllers\AgeQuestionController;
use Gestao\Controllers\AgeQuizController;
use Gestao\Controllers\BooksController;
use Gestao\Controllers\ConnectionController;
use Gestao\Controllers\CountryController;
use Gestao\Controllers\ErrorLogController;
use Gestao\Controllers\JokeController;
use Gestao\Controllers\ProxyController;
use Gestao\Controllers\StatusController;
use Gestao\Controllers\SystemController;
use Gestao\Controllers\WelcomeController;
use Gestao\Repositories\AdminRepository;
use Gestao\Repositories\AgeQuestionRepository;
use Gestao\Repositories\BookRecommendationRepository;
use Gestao\Repositories\BooksDownloadRepository;
use Gestao\Repositories\BotStatusRepository;
use Gestao\Repositories\CountryRepository;
use Gestao\Repositories\ErrorLogRepository;
use Gestao\Repositories\JokeRepository;
use Gestao\Repositories\ProxyRepository;
use Gestao\Repositories\UserAgeRepository;
use Gestao\Repositories\VersionRepository;
use Gestao\Repositories\WelcomeConfigRepository;

require __DIR__ . '/../src/Config.php';
require __DIR__ . '/../src/Database.php';
require __DIR__ . '/../src/Auth.php';
require __DIR__ . '/../src/Middleware.php';
require __DIR__ . '/../src/BotHealth.php';
require __DIR__ . '/../src/GeminiClient.php';
require __DIR__ . '/../src/Pm2.php';
require __DIR__ . '/../src/Repositories/AdminRepository.php';
require __DIR__ . '/../src/Repositories/AgeQuestionRepository.php';
require __DIR__ . '/../src/Repositories/BooksDownloadRepository.php';
require __DIR__ . '/../src/Repositories/BookRecommendationRepository.php';
require __DIR__ . '/../src/Repositories/BotStatusRepository.php';
require __DIR__ . '/../src/Repositories/CountryRepository.php';
require __DIR__ . '/../src/Repositories/ErrorLogRepository.php';
require __DIR__ . '/../src/Repositories/JokeRepository.php';
require __DIR__ . '/../src/Repositories/ProxyRepository.php';
require __DIR__ . '/../src/Repositories/UserAgeRepository.php';
require __DIR__ . '/../src/Repositories/VersionRepository.php';
require __DIR__ . '/../src/Repositories/WelcomeConfigRepository.php';
require __DIR__ . '/../src/Controllers/AuthController.php';
require __DIR__ . '/../src/Controllers/AdminController.php';
require __DIR__ . '/../src/Controllers/AgeQuestionController.php';
require __DIR__ . '/../src/Controllers/AgeQuizController.php';
require __DIR__ . '/../src/Controllers/BooksController.php';
require __DIR__ . '/../src/Controllers/ConnectionController.php';
require __DIR__ . '/../src/Controllers/CountryController.php';
require __DIR__ . '/../src/Controllers/ErrorLogController.php';
require __DIR__ . '/../src/Controllers/JokeController.php';
require __DIR__ . '/../src/Controllers/ProxyController.php';
require __DIR__ . '/../src/Controllers/StatusController.php';
require __DIR__ . '/../src/Controllers/SystemController.php';
require __DIR__ . '/../src/Controllers/WelcomeController.php';

session_start();

try {
    $db = new Database();
} catch (\PDOException $e) {
    // Quem consulta o /status espera JSON e um 503, nao uma pagina de erro.
    if (rtrim((string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH), '/') === '/status') {
        http_response_code(503);
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');
        echo json_encode(['ok' => false, 'state' => 'unknown', 'error' => 'database_unavailable']);
        exit;
    }
    throw $e;
}
$adminsRepo = new AdminRepository($db->pdo());
$downloadsRepo = new BooksDownloadRepository($db->pdo());
$recommendationsRepo = new BookRecommendationRepository($db->pdo());
$jokesRepo = new JokeRepository($db->pdo());
$welcomeRepo = new WelcomeConfigRepository($db->pdo());
$countriesRepo = new CountryRepository($db->pdo());
$errorLogsRepo = new ErrorLogRepository($db->pdo());
$proxiesRepo = new ProxyRepository($db->pdo());
$ageQuestionsRepo = new AgeQuestionRepository($db->pdo());
$botStatusRepo = new BotStatusRepository($db->pdo());
$versionRepo = new VersionRepository($db->pdo());
$auth = new Auth($adminsRepo);
$middleware = new Middleware($adminsRepo);

$authController = new AuthController($auth, $adminsRepo);
$adminController = new AdminController($adminsRepo);
$booksController = new BooksController($downloadsRepo, $recommendationsRepo);
$jokeController = new JokeController($jokesRepo);
$systemController = new SystemController(new Pm2(), $botStatusRepo);
$welcomeController = new WelcomeController($welcomeRepo);
$countryController = new CountryController($countriesRepo);
$errorLogController = new ErrorLogController($errorLogsRepo);
$proxyController = new ProxyController($proxiesRepo);
$ageQuestionController = new AgeQuestionController($ageQuestionsRepo);
$ageQuizController = new AgeQuizController($ageQuestionsRepo, new UserAgeRepository($db->pdo()), $errorLogsRepo);
$connectionController = new ConnectionController($botStatusRepo);
$statusController = new StatusController($botStatusRepo, $errorLogsRepo, $versionRepo);

$path = rtrim((string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH), '/');

if ($path === '/admin') {
    $route = 'admin';
} elseif ($path === '/sua-idade') {
    $route = 'sua-idade';
} elseif ($path === '/status') {
    $route = 'status';
} else {
    $route = (string) ($_GET['route'] ?? 'home');
}

if ($route === 'login') {
    header('Location: /admin', true, 301);
    exit;
}

$publicRoutes = ['home', 'admin', 'sua-idade', 'status'];

if (!in_array($route, $publicRoutes, true)) {
    $middleware->requireAuth($route);
}

switch ($route) {
    case 'home':
        $currentVersion = $versionRepo->latest();
        require __DIR__ . '/../src/Views/home.php';
        break;
    case 'admin':
        $authController->login();
        break;
    case 'logout':
        $authController->logout();
        break;
    case 'change-password':
        $adminController->changePassword();
        break;
    case 'admins':
        $adminController->createAdmin();
        break;
    case 'books':
        $booksController->index();
        break;
    case 'welcome':
        $welcomeController->index();
        break;
    case 'countries':
        $countryController->index();
        break;
    case 'system':
        $systemController->index();
        break;
    case 'status':
        $statusController->index();
        break;
    case 'connection':
        $connectionController->index();
        break;
    case 'jokes':
        $jokeController->index();
        break;
    case 'proxies':
        $proxyController->index();
        break;
    case 'sua-idade':
        $ageQuizController->index();
        break;
    case 'age-questions':
        $ageQuestionController->index();
        break;
    case 'errors':
    default:
        $errorLogController->index();
        break;
}
