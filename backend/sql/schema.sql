-- KanjiScroll schema (MySQL)
-- NOTE: This is an initial schema intended for local/prod bootstrapping.

SET NAMES utf8mb4;
SET time_zone = '+00:00';

CREATE TABLE IF NOT EXISTS uploads (
  id CHAR(36) NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  stored_pdf_path TEXT NOT NULL,
  mode ENUM('kanji', 'vocab') NOT NULL,
  status ENUM('uploaded', 'extracting', 'extracted', 'processing', 'completed', 'failed') NOT NULL DEFAULT 'uploaded',
  extracted_zip_path TEXT NULL,
  error TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS text_chunks (
  id BIGINT NOT NULL AUTO_INCREMENT,
  upload_id CHAR(36) NOT NULL,
  chunk_index INT NOT NULL,
  page_number INT NULL,
  raw_text LONGTEXT NOT NULL,
  cleaned_text LONGTEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_upload_chunk (upload_id, chunk_index),
  KEY idx_chunks_upload (upload_id),
  CONSTRAINT fk_chunks_upload
    FOREIGN KEY (upload_id) REFERENCES uploads(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chunk_jobs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  upload_id CHAR(36) NOT NULL,
  chunk_id BIGINT NOT NULL,
  status ENUM('pending', 'processing', 'completed', 'failed') NOT NULL DEFAULT 'pending',
  attempts INT NOT NULL DEFAULT 0,
  next_run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_at DATETIME NULL,
  locked_by VARCHAR(64) NULL,
  last_error TEXT NULL,
  last_duration_ms INT NULL,
  last_cleaned_text LONGTEXT NULL,
  last_ai_raw_response LONGTEXT NULL,
  last_ai_parsed_json LONGTEXT NULL,
  last_extracted_combinations LONGTEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_jobs_status_next (status, next_run_at),
  KEY idx_jobs_upload (upload_id),
  KEY idx_jobs_chunk (chunk_id),
  CONSTRAINT fk_jobs_upload
    FOREIGN KEY (upload_id) REFERENCES uploads(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_jobs_chunk
    FOREIGN KEY (chunk_id) REFERENCES text_chunks(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS job_logs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  upload_id CHAR(36) NULL,
  job_id BIGINT NULL,
  level ENUM('debug', 'info', 'warn', 'error') NOT NULL,
  message VARCHAR(255) NOT NULL,
  data JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_logs_created (created_at),
  KEY idx_logs_upload (upload_id),
  KEY idx_logs_job (job_id),
  CONSTRAINT fk_logs_upload
    FOREIGN KEY (upload_id) REFERENCES uploads(id)
    ON DELETE SET NULL,
  CONSTRAINT fk_logs_job
    FOREIGN KEY (job_id) REFERENCES chunk_jobs(id)
    ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Learning data

CREATE TABLE IF NOT EXISTS kanji (
  id BIGINT NOT NULL AUTO_INCREMENT,
  kanji VARCHAR(16) NOT NULL,
  onyomi VARCHAR(64) NULL,
  kunyomi VARCHAR(64) NULL,
  meaning_en TEXT NOT NULL,
  meaning_uz TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_kanji (kanji)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kanji_combinations (
  id BIGINT NOT NULL AUTO_INCREMENT,
  kanji_id BIGINT NOT NULL,
  word VARCHAR(64) NOT NULL,
  reading VARCHAR(128) NOT NULL,
  meaning_en TEXT NOT NULL,
  meaning_uz TEXT NOT NULL,
  example_sentence TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_combo_kanji (kanji_id),
  KEY idx_combo_word (word),
  CONSTRAINT fk_combo_kanji
    FOREIGN KEY (kanji_id) REFERENCES kanji(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS vocabulary (
  id BIGINT NOT NULL AUTO_INCREMENT,
  word VARCHAR(128) NOT NULL,
  reading VARCHAR(128) NOT NULL,
  meaning_en TEXT NOT NULL,
  meaning_uz TEXT NOT NULL,
  example_sentence TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_vocab_word (word)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
