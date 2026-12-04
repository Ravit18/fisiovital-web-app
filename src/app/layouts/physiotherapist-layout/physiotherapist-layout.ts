import { Component, DestroyRef, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { VoiceAssistant } from '../../core/components/voice-assistant/voice-assistant';
import { AuthService } from '../../core/services/auth.service';
import { NotificationsStore } from '../../core/services/notifications.store';

/**
 * Layout of the physiotherapist group (/physiotherapist/...). Every page draws its own header (menu, bell, profile), so the layout only holds the
 * outlet and the voice assistant, and refreshes the unread notifications on each navigation.
 */
@Component({
  selector: 'app-physiotherapist-layout',
  imports: [RouterOutlet, VoiceAssistant],
  templateUrl: './physiotherapist-layout.html',
  styleUrl: '../../styles/app-layout.scss',
})
export class PhysiotherapistLayout {
  protected readonly auth = inject(AuthService);
  private readonly notifications = inject(NotificationsStore);
  private readonly router = inject(Router);

  constructor() {
    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed(inject(DestroyRef)),
      )
      .subscribe(() => {
        const path = this.router.url.split(/[?#]/)[0];
        if (this.auth.isSignedIn() && path !== '/physiotherapist/notifications') {
          this.notifications.load().subscribe({ error: () => undefined });
        }
      });
  }
}
