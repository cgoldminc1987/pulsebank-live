const express = require('express');
const router = express.Router();
const {
  squareStatusHandler,
  squareOAuthCallback,
  squareRedeemHandler,
  squareWebhookHandler,
} = require('../adapters/square');

router.get('/status', squareStatusHandler);
router.get('/oauth/callback', squareOAuthCallback);
router.post('/redeem', squareRedeemHandler);
router.post('/webhook', squareWebhookHandler);

module.exports = router;
