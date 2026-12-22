<?php
// Speedy Sports Props API: checkout. All logic lives outside the web root, in server/.
ini_set('display_errors', '0');
require __DIR__ . '/../../server/bootstrap.php';
ssp_endpoint('checkout');
