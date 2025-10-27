# UID Manager - Project Documentation

## Overview
UID Manager is a professional web application for managing User IDs (UIDs) with Discord OAuth integration, MongoDB database, cryptocurrency payment processing via NOWPayments, and comprehensive security features including 2FA.

**Current State:** Migrated from Vercel to Replit (October 27, 2025)
**Tech Stack:** Node.js, Express.js, MongoDB, Passport.js, Discord OAuth
**Port:** 5000 (configured for Replit environment)

## Recent Changes

### October 27, 2025 - Vercel to Replit Migration
1. **Security Improvements:**
   - Removed hardcoded admin credentials (now uses ADMIN_PASSWORD env var)
   - Enforced SESSION_SECRET requirement (app won't start without it)
   - Maintained secure session management with MongoDB store

2. **Replit Compatibility:**
   - Server configured to bind to 0.0.0.0:5000 (Replit requirement)
   - Dependencies installed via npm
   - Workflow configured for continuous running

3. **UI Modernization:**
   - Completely rebuilt CSS with modern CSS variables and smooth animations
   - Added hardware-accelerated transitions for better performance  
   - Implemented smooth hover effects, fade-ins, and micro-interactions
   - Added glassmorphism and gradient effects for professional look
   - Optimized scrollbars, tables, and form inputs
   - Responsive design improvements for mobile/tablet
   - Better loading states with skeleton screens and spinners
   - All animations use cubic-bezier easing for smooth motion

## Project Architecture

### Backend Structure
- **server.js**: Main Express server with all routes and middleware
- **config/passport.js**: Discord OAuth configuration
- **models/**: MongoDB schemas (User, UID, Activity, LoginHistory, Invoice)
- **services/**: Business logic (Discord, Email, Payment, Restoration)
- **middleware/**: Network fingerprinting for security

### Frontend Structure
- **views/**: HTML templates for all pages
  - login.html, dashboard.html, guest-dashboard.html
  - admin.html, packages.html, settings.html, security.html, invoices.html
- **public/css/**: Modernized, performance-optimized stylesheets
- **public/js/**: Client-side JavaScript with toast notifications

### Features
1. **Authentication System:**
   - Traditional username/password login
   - Discord OAuth integration for guest passes
   - Two-Factor Authentication (2FA) via speakeasy
   - Network fingerprinting to prevent account sharing
   - Session management with MongoDB store

2. **UID Management:**
   - Create UIDs with duration packages (1-30 days)
   - Credit-based system
   - Delete UIDs (requires 2FA)
   - Guest pass system (1 free UID via Discord verification)

3. **Admin Features:**
   - User management (add/remove credits, pause accounts)
   - Multiple admin levels (Admin, Super Admin, Owner, Limited Admin)
   - Activity logging and login history
   - Member restoration (Discord integration)

4. **Payment System:**
   - NOWPayments cryptocurrency integration
   - Invoice generation with PDF export
   - Automated webhook handling

5. **Security Features:**
   - Network fingerprinting (locks account to specific network)
   - 2FA with backup codes
   - Password change with verification
   - Account lock mechanisms
   - Session security with httpOnly cookies

## Environment Variables

### Required (App Won't Start Without These)
- **SESSION_SECRET**: Secure session secret key (CRITICAL - app will exit if missing)
- **MONGODB_URI**: MongoDB connection string (required for database)
- **ADMIN_PASSWORD**: Admin account password (CRITICAL - app will exit if missing and no admin exists)

### Discord Integration
- **DISCORD_CLIENT_ID**: Discord OAuth application client ID
- **DISCORD_CLIENT_SECRET**: Discord OAuth secret
- **DISCORD_CALLBACK_URL**: OAuth callback URL (your-replit-url/auth/discord/callback)
- **DISCORD_WEBHOOK_URL**: Discord webhook for notifications

### Payment Processing
- **NOWPAYMENTS_API_KEY**: NOWPayments API key for crypto payments
- **BASE_URL**: Your application's base URL (Replit URL)

### Email Service (Optional)
- **EMAIL_HOST**: SMTP server (default: smtp.gmail.com)
- **EMAIL_PORT**: SMTP port (default: 587)
- **EMAIL_USER**: Email address for sending
- **EMAIL_PASS**: Email password or app-specific password
- **EMAIL_FROM**: From address for emails


## User Preferences
- **UI Style**: Modern, smooth, professional design with gradients and animations
- **Performance**: Hardware-accelerated CSS animations for smooth 60fps experience
- **Color Scheme**: Minimalist black/white with accent gradients
- **Responsiveness**: Mobile-first design with responsive breakpoints

## Development Workflow

### Starting the Server
```bash
npm start
```
Server runs on port 5000 and binds to 0.0.0.0 for Replit compatibility.

### Database
- MongoDB connection with automatic reconnection on disconnect
- Automatic migration scripts run on startup
- Admin user auto-created on first run

### Security Notes
- Passwords stored in plain text (consider bcrypt for production)
- SESSION_SECRET is enforced and required
- Network fingerprinting prevents multi-device access for regular users
- Admins and Guests exempt from network fingerprinting

## Security Status

**Current Status:** Development/Testing Ready
**Production Ready:** ⚠️ NO - Critical security items must be addressed first

### Critical Security Issues to Address Before Production:
1. **Password Storage:** Passwords are currently stored in plaintext. Must implement bcrypt hashing before production use.
2. **Deprecated Package:** passport-discord package is no longer maintained. Should migrate to maintained alternative.
3. **NPM Vulnerabilities:** 2 high severity vulnerabilities need review and remediation.

### Security Features Implemented:
- ✅ SESSION_SECRET is required (app will not start without it)
- ✅ ADMIN_PASSWORD is required (no default fallback)
- ✅ Network fingerprinting prevents account sharing
- ✅ Two-Factor Authentication (2FA) available
- ✅ Session security with httpOnly cookies
- ✅ Activity logging and login history

## Dependencies
See package.json for full list. Key dependencies:
- express: Web framework
- mongoose: MongoDB ODM
- passport-discord: OAuth authentication
- speakeasy: 2FA implementation
- qrcode: QR code generation for 2FA
- pdfkit: PDF invoice generation
- nodemailer: Email functionality
- @nowpaymentsio/nowpayments-api-js: Payment processing

## Support
For issues or questions about the UID Manager application, contact the administrator or review the codebase documentation.

---
**Last Updated:** October 27, 2025
**Version:** 2.0.0
**Status:** Development/Testing Ready (NOT production-ready until password hashing implemented)
