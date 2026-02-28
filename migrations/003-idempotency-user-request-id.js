'use strict';

/** Idempotency scope is (user_id, request_id), not global request_id. */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS bonus_transactions_request_id_uq;
    `);
    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX bonus_transactions_user_request_id_uniq
      ON bonus_transactions (user_id, request_id)
      WHERE request_id IS NOT NULL;
    `);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS bonus_transactions_user_request_id_uniq;
    `);
    // Original unique on request_id (from 002) is not recreated — idempotency scope is (user_id, request_id).
  },
};
