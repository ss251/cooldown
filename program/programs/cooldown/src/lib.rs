use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token_interface::{
    close_account, transfer_checked, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL");

const MAX_LOCK_SECS: i64 = 366 * 24 * 3600;

#[program]
pub mod cooldown {
    use super::*;

    pub fn lock_sol(ctx: Context<LockSol>, vault_id: u64, amount: u64, unlock_at: i64, cosigner: Option<Pubkey>) -> Result<()> {
        let now = check_new_lock(&ctx.accounts.owner.key(), amount, unlock_at, cosigner)?;
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                system_program::Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            amount,
        )?;
        let vault = &mut ctx.accounts.vault;
        vault.set_inner(Vault {
            owner: ctx.accounts.owner.key(),
            vault_id,
            mint: None,
            amount,
            locked_at: now,
            unlock_at,
            cosigner,
            released_early: false,
            bump: ctx.bumps.vault,
        });
        emit!(Locked { vault: vault.key(), owner: vault.owner, mint: None, amount, unlock_at, cosigner });
        Ok(())
    }

    pub fn lock_token(ctx: Context<LockToken>, vault_id: u64, amount: u64, unlock_at: i64, cosigner: Option<Pubkey>) -> Result<()> {
        let now = check_new_lock(&ctx.accounts.owner.key(), amount, unlock_at, cosigner)?;
        transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.owner_tokens.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault_tokens.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        let mint = ctx.accounts.mint.key();
        let vault = &mut ctx.accounts.vault;
        vault.set_inner(Vault {
            owner: ctx.accounts.owner.key(),
            vault_id,
            mint: Some(mint),
            amount,
            locked_at: now,
            unlock_at,
            cosigner,
            released_early: false,
            bump: ctx.bumps.vault,
        });
        emit!(Locked { vault: vault.key(), owner: vault.owner, mint: Some(mint), amount, unlock_at, cosigner });
        Ok(())
    }

    pub fn extend(ctx: Context<Extend>, unlock_at: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &mut ctx.accounts.vault;
        require!(unlock_at > vault.unlock_at, CooldownError::CanOnlyExtend);
        require!(unlock_at > now, CooldownError::UnlockInPast);
        require!(unlock_at <= now + MAX_LOCK_SECS, CooldownError::TooLong);
        vault.unlock_at = unlock_at;
        vault.released_early = false;
        emit!(Extended { vault: vault.key(), unlock_at });
        Ok(())
    }

    pub fn release_early(ctx: Context<ReleaseEarly>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.released_early = true;
        emit!(ReleasedEarly { vault: vault.key(), cosigner: ctx.accounts.cosigner.key() });
        Ok(())
    }

    pub fn withdraw_sol(ctx: Context<WithdrawSol>) -> Result<()> {
        let vault = &ctx.accounts.vault;
        require!(vault.mint.is_none(), CooldownError::WrongAsset);
        let early = check_unlocked(vault)?;
        emit!(Withdrawn { vault: vault.key(), owner: vault.owner, amount: vault.amount, early });
        Ok(())
    }

    pub fn withdraw_token(ctx: Context<WithdrawToken>) -> Result<()> {
        let vault = &ctx.accounts.vault;
        require!(vault.mint == Some(ctx.accounts.mint.key()), CooldownError::WrongAsset);
        let early = check_unlocked(vault)?;
        let owner = vault.owner;
        let id = vault.vault_id.to_le_bytes();
        let seeds: &[&[u8]] = &[b"vault", owner.as_ref(), &id, &[vault.bump]];
        let signer = &[seeds];
        let program = ctx.accounts.token_program.key();
        transfer_checked(
            CpiContext::new_with_signer(
                program,
                TransferChecked {
                    from: ctx.accounts.vault_tokens.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.owner_tokens.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                signer,
            ),
            ctx.accounts.vault_tokens.amount,
            ctx.accounts.mint.decimals,
        )?;
        close_account(CpiContext::new_with_signer(
            program,
            CloseAccount {
                account: ctx.accounts.vault_tokens.to_account_info(),
                destination: ctx.accounts.owner.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            signer,
        ))?;
        emit!(Withdrawn { vault: ctx.accounts.vault.key(), owner, amount: ctx.accounts.vault.amount, early });
        Ok(())
    }
}

fn check_new_lock(owner: &Pubkey, amount: u64, unlock_at: i64, cosigner: Option<Pubkey>) -> Result<i64> {
    let now = Clock::get()?.unix_timestamp;
    require!(amount > 0, CooldownError::ZeroAmount);
    require!(cosigner != Some(*owner), CooldownError::CosignerIsOwner);
    require!(unlock_at > now, CooldownError::UnlockInPast);
    require!(unlock_at <= now + MAX_LOCK_SECS, CooldownError::TooLong);
    Ok(now)
}

fn check_unlocked(vault: &Vault) -> Result<bool> {
    if Clock::get()?.unix_timestamp >= vault.unlock_at {
        return Ok(false);
    }
    require!(vault.released_early, CooldownError::StillLocked);
    Ok(true)
}

#[derive(Accounts)]
#[instruction(vault_id: u64)]
pub struct LockSol<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Vault::INIT_SPACE, seeds = [b"vault", owner.key().as_ref(), &vault_id.to_le_bytes()], bump)]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(vault_id: u64)]
pub struct LockToken<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Vault::INIT_SPACE, seeds = [b"vault", owner.key().as_ref(), &vault_id.to_le_bytes()], bump)]
    pub vault: Account<'info, Vault>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = owner, token::token_program = token_program)]
    pub owner_tokens: InterfaceAccount<'info, TokenAccount>,
    #[account(init, payer = owner, seeds = [b"tokens", vault.key().as_ref()], bump, token::mint = mint, token::authority = vault, token::token_program = token_program)]
    pub vault_tokens: InterfaceAccount<'info, TokenAccount>,
    #[account(address = anchor_spl::token::ID @ CooldownError::UnsupportedToken)]
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Extend<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, seeds = [b"vault", owner.key().as_ref(), &vault.vault_id.to_le_bytes()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct ReleaseEarly<'info> {
    pub cosigner: Signer<'info>,
    #[account(mut, constraint = vault.cosigner == Some(cosigner.key()) @ CooldownError::NotCosigner, seeds = [b"vault", vault.owner.as_ref(), &vault.vault_id.to_le_bytes()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct WithdrawSol<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, close = owner, seeds = [b"vault", owner.key().as_ref(), &vault.vault_id.to_le_bytes()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct WithdrawToken<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, close = owner, seeds = [b"vault", owner.key().as_ref(), &vault.vault_id.to_le_bytes()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, seeds = [b"tokens", vault.key().as_ref()], bump, token::mint = mint, token::authority = vault, token::token_program = token_program)]
    pub vault_tokens: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = owner, token::token_program = token_program)]
    pub owner_tokens: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub owner: Pubkey,
    pub vault_id: u64,
    pub mint: Option<Pubkey>,
    pub amount: u64,
    pub locked_at: i64,
    pub unlock_at: i64,
    pub cosigner: Option<Pubkey>,
    pub released_early: bool,
    pub bump: u8,
}

#[event]
pub struct Locked {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub mint: Option<Pubkey>,
    pub amount: u64,
    pub unlock_at: i64,
    pub cosigner: Option<Pubkey>,
}

#[event]
pub struct Extended {
    pub vault: Pubkey,
    pub unlock_at: i64,
}

#[event]
pub struct ReleasedEarly {
    pub vault: Pubkey,
    pub cosigner: Pubkey,
}

#[event]
pub struct Withdrawn {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
    pub early: bool,
}

#[error_code]
pub enum CooldownError {
    #[msg("Amount must be more than zero")]
    ZeroAmount,
    #[msg("The unlock time must be in the future")]
    UnlockInPast,
    #[msg("A lock can last at most a year")]
    TooLong,
    #[msg("This vault is still locked")]
    StillLocked,
    #[msg("A lock can only be made longer")]
    CanOnlyExtend,
    #[msg("This vault holds a different asset")]
    WrongAsset,
    #[msg("Only the friend named on this vault can release it early")]
    NotCosigner,
    #[msg("The friend who can release a lock early must be a different wallet")]
    CosignerIsOwner,
    #[msg("Only classic SPL tokens can be locked; Token-2022 mints are refused")]
    UnsupportedToken,
}
