const crypto = require('crypto');

// Codes and tokens guard accounts, so they come from a cryptographic source
const generateVerificationCode = (length = 6) => {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += String(crypto.randomInt(0, 10));
  }
  return code;
};

const generateRandomToken = (length = 32) => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let token = '';
  
  for (let i = 0; i < length; i++) {
    token += chars.charAt(crypto.randomInt(0, chars.length));
  }
  
  return token;
};

module.exports = {
  generateVerificationCode,
  generateRandomToken
};